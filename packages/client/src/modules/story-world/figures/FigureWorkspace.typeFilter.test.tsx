import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { type ButtonHTMLAttributes, type ReactNode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import { quiltorClient } from "../../../platform";
import type { FigureState } from "../model";
import { FigureWorkspace } from "./FigureWorkspace";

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
    return (
      <div
        data-testid="figure-flow"
        data-connection-line-type={connectionLineType}
        data-default-edge-type={defaultEdgeOptions?.type}
      >
        {nodes.map((node) => (
          <div key={node.id}>
            <output aria-label={`Kontext ${node.id}`}></output>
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

const KEY = "quiltor:figure-hidden-kinds:w1";

const world: FigureState = {
  nodes: [
    { id: "a", x: 0, y: 0, name: "Ada", type: "person" },
    { id: "b", x: 300, y: 0, name: "Bela", type: "person" },
    { id: "h", x: 150, y: 240, name: "Hafen", type: "ort" },
    { id: "f", x: 450, y: 240, name: "Fuchs", type: "tier" },
  ],
  edges: [
    { id: "ab", from: "a", to: "b", label: "Freundschaft" },
    { id: "ah", from: "a", to: "h", label: "Wohnt" },
  ],
};

function Harness({
  onChange = vi.fn(),
  targetId,
  worldId = "w1",
  initial = world,
}: {
  onChange?: (state: FigureState) => void;
  targetId?: string;
  worldId?: string;
  initial?: FigureState;
}) {
  const [state, setState] = useState(initial);
  return (
    <I18nProvider>
      <FigureWorkspace
        state={state}
        worldId={worldId}
        onChange={(next) => {
          onChange(next);
          setState(next);
        }}
        targetId={targetId}
      />
    </I18nProvider>
  );
}

const nodeButton = (id: string) => screen.queryByRole("button", { name: `Testauswahl ${id}` });
const edgeButton = (id: string) => screen.queryByRole("button", { name: `Kante ${id}` });
const note = () => document.querySelector<HTMLElement>(".figure-filter-note");
const typeItem = (name: string) => screen.getByRole("menuitemcheckbox", { name });

function openTypeMenu() {
  fireEvent.click(screen.getByRole("button", { name: /^Anzeigen/ }));
}

beforeEach(() => {
  quiltorClient.platform.preferences.remove(KEY);
});
afterEach(() => {
  cleanup();
  quiltorClient.platform.preferences.remove(KEY);
});

describe("showing and hiding element types on the figure board", () => {
  it("says the state of each type to a screen reader and hides the type with its relationships", () => {
    render(<Harness />);
    expect(nodeButton("h")).toBeInTheDocument();
    expect(edgeButton("ah")).toBeInTheDocument();

    openTypeMenu();
    expect(typeItem("Ort")).toHaveAttribute("aria-checked", "true");
    expect(typeItem("Figur")).toHaveAttribute("aria-checked", "true");
    fireEvent.click(typeItem("Ort"));

    // The menu stays open: several types can be switched in a row.
    expect(typeItem("Ort")).toHaveAttribute("aria-checked", "false");
    expect(typeItem("Figur")).toHaveAttribute("aria-checked", "true");
    expect(nodeButton("h")).not.toBeInTheDocument();
    expect(edgeButton("ah")).not.toBeInTheDocument();
    expect(nodeButton("a")).toBeInTheDocument();
    expect(edgeButton("ab")).toBeInTheDocument();
    expect(nodeButton("f")).toBeInTheDocument();
  });

  it("switches a type by keyboard", () => {
    render(<Harness />);
    openTypeMenu();
    const item = typeItem("Tier");
    item.focus();
    fireEvent.keyDown(item, { key: "Enter" });
    fireEvent.click(item);
    expect(nodeButton("f")).not.toBeInTheDocument();
  });

  it("keeps the choice per world on this device, outside the document", () => {
    const onChange = vi.fn();
    const first = render(<Harness onChange={onChange} />);
    openTypeMenu();
    fireEvent.click(typeItem("Ort"));
    expect(quiltorClient.platform.preferences.get(KEY)).toBe('["ort"]');
    expect(onChange).not.toHaveBeenCalled();
    first.unmount();

    render(<Harness />);
    expect(nodeButton("h")).not.toBeInTheDocument();
    expect(nodeButton("a")).toBeInTheDocument();
    cleanup();

    render(<Harness worldId="other" />);
    expect(nodeButton("h")).toBeInTheDocument();
  });

  it("ignores a stored value it does not know", () => {
    quiltorClient.platform.preferences.set(KEY, '["gibtsnicht",7]');
    render(<Harness />);
    expect(nodeButton("h")).toBeInTheDocument();
    quiltorClient.platform.preferences.set(KEY, "{kaputt");
    cleanup();
    render(<Harness />);
    expect(nodeButton("h")).toBeInTheDocument();
  });

  it("says what is hidden, counts what is shown and shows all again", () => {
    render(<Harness />);
    const toolbar = within(screen.getByRole("toolbar", { name: "Figuren & Welt" }));
    expect(toolbar.getByText(/4 Elemente/)).toBeInTheDocument();
    expect(screen.queryByText(/^Ausgeblendet/)).not.toBeInTheDocument();
    openTypeMenu();
    fireEvent.click(typeItem("Ort"));
    fireEvent.click(typeItem("Tier"));

    expect(note()).toHaveTextContent("Ausgeblendet: Ort, Tier");
    expect(toolbar.getByText(/2 von 4 Elementen/)).toBeInTheDocument();

    fireEvent.click(within(note() as HTMLElement).getByRole("button", { name: "Alle zeigen" }));
    expect(nodeButton("h")).toBeInTheDocument();
    expect(nodeButton("f")).toBeInTheDocument();
    expect(note()).toBeNull();
    expect(quiltorClient.platform.preferences.get(KEY)).toBeNull();
  });

  it("cuts a long list of hidden types for the eye and keeps it whole for a screen reader", () => {
    render(<Harness />);
    openTypeMenu();
    for (const name of ["Ort", "Konzept", "Tier", "Organisation"]) fireEvent.click(typeItem(name));
    const chip = note() as HTMLElement;
    expect(chip.querySelector(".sr-only")).toHaveTextContent(
      "Ausgeblendet: Ort, Konzept, Tier, Organisation",
    );
    expect(chip.querySelector(".design-chip")).toHaveTextContent("Ausgeblendet: Ort, Konzept +2");
    expect(chip.querySelector("ul")).toHaveAttribute("aria-hidden", "true");
  });

  it("does not look like an empty world when everything is hidden", () => {
    render(<Harness />);
    openTypeMenu();
    for (const name of ["Figur", "Ort", "Konzept", "Tier", "Organisation", "Objekt"]) {
      fireEvent.click(typeItem(name));
    }
    expect(screen.getByText("Alle Elemente sind ausgeblendet")).toBeInTheDocument();
    expect(screen.queryByText("Noch keine Figuren oder Tiere.")).not.toBeInTheDocument();
    expect(nodeButton("a")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Alle zeigen" }));
    expect(nodeButton("a")).toBeInTheDocument();
  });

  it("shows a hidden element that is opened from search or a mention", () => {
    quiltorClient.platform.preferences.set(KEY, '["ort"]');
    const view = render(<Harness targetId="a" />);
    expect(nodeButton("h")).not.toBeInTheDocument();
    view.unmount();

    render(<Harness targetId="h" />);
    expect(nodeButton("h")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Hafen");
  });

  it("closes the panel of an element whose type is hidden", () => {
    render(<Harness />);
    fireEvent.click(nodeButton("h") as HTMLElement);
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Hafen");
    openTypeMenu();
    fireEvent.click(typeItem("Ort"));
    expect(screen.queryByRole("textbox", { name: "Name" })).not.toBeInTheDocument();
  });

  it("shows the type again when an element of it is created", () => {
    quiltorClient.platform.preferences.set(KEY, '["person"]');
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    expect(nodeButton("a")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Element" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Figur" }));
    expect(onChange).toHaveBeenCalled();
    expect(nodeButton("a")).toBeInTheDocument();
  });
});
