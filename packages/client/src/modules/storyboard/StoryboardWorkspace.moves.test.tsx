import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { NodeChange } from "@xyflow/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n";
import { createDefaultStoryboardState, type StoryboardState } from "./model";
import { StoryboardWorkspace } from "./StoryboardWorkspace";

// What React Flow reports of moved and selected cards, handed to the workspace as it reports it.

type ShownNode = {
  id: string;
  position: { x: number; y: number };
  selected?: boolean;
  style?: Record<string, unknown>;
};
type FlowProps = {
  nodes: ShownNode[];
  onNodesChange: (changes: NodeChange[]) => void;
  onNodeClick: (event: unknown, node: ShownNode) => void;
  onNodeDragStop: (event: unknown, node: ShownNode) => void;
  onEdgeClick: (event: unknown, edge: { id: string }) => void;
};
const flow = vi.hoisted(() => ({ props: null as FlowProps | null }));

vi.mock("@xyflow/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@xyflow/react")>()),
  Background: () => null,
  Controls: () => null,
  MiniMap: () => null,
  Panel: () => null,
  ReactFlow: (props: FlowProps) => {
    flow.props = props;
    return null;
  },
}));

afterEach(cleanup);

function props(): FlowProps {
  if (!flow.props) throw new Error("ReactFlow was not rendered");
  return flow.props;
}

function open(more: StoryboardState["nodes"] = []) {
  const start = createDefaultStoryboardState();
  const boardId = start.boards[0].id;
  const note = (id: string, x: number) => ({
    id,
    boardId,
    kind: "note" as const,
    label: id,
    text: "",
    x,
    y: 100,
    width: 100,
    height: 80,
    zIndex: 1,
  });
  const world: StoryboardState = {
    ...start,
    nodes: [
      {
        id: "group",
        boardId,
        kind: "group",
        label: "group",
        text: "",
        x: 0,
        y: 0,
        width: 200,
        height: 300,
        zIndex: 0,
      },
      note("inside", 40),
      note("a", 400),
      note("b", 600),
      ...more,
    ],
    edges: [{ id: "edge", boardId, sourceNodeId: "inside", targetNodeId: "a" }],
  };
  const latest = { state: world, changes: 0 };
  function Workspace() {
    const [state, setState] = useState(world);
    return (
      <I18nProvider>
        <StoryboardWorkspace
          state={state}
          candidates={[]}
          onChange={(next: StoryboardState) => {
            latest.state = next;
            latest.changes += 1;
            setState(next);
          }}
          onOpenReference={vi.fn()}
        />
      </I18nProvider>
    );
  }
  render(<Workspace />);
  return latest;
}

const shown = (id: string) => {
  const node = props().nodes.find((candidate) => candidate.id === id);
  if (!node) throw new Error(`${id} is not drawn`);
  return node;
};
const selected = () =>
  props()
    .nodes.filter((node) => node.selected)
    .map((node) => node.id);
const stored = (state: StoryboardState) =>
  Object.fromEntries(state.nodes.map(({ id, x }) => [id, x]));
const to = (id: string, x: number, dragging = false): NodeChange => ({
  id,
  type: "position",
  position: { x, y: 100 },
  dragging,
});
const select = (...changes: [id: string, selected: boolean][]) =>
  act(() =>
    props().onNodesChange(changes.map(([id, on]) => ({ id, type: "select", selected: on }))),
  );
const press = (key: string) =>
  act(() => void fireEvent.keyDown(document.body, { key, bubbles: true }));
const release = (key: string) =>
  act(() => void fireEvent.keyUp(document.body, { key, bubbles: true }));

describe("cards of the storyboard that React Flow moves and selects (T-698)", () => {
  it("are all stored at the end of a dragged selection, in one change", () => {
    const latest = open();
    act(() => {
      props().onNodesChange([to("a", 460, true), to("b", 660, true)]);
      props().onNodesChange([to("a", 460), to("b", 660)]);
      props().onNodeDragStop(null, { id: "a", position: { x: 460, y: 100 } });
    });
    expect(stored(latest.state)).toEqual({ group: 0, inside: 40, a: 460, b: 660 });
    expect(latest.changes).toBe(1);
  });

  it("follow the pointer while being resized, past floor and cap (T-373)", () => {
    const [boardId] = createDefaultStoryboardState().boards.map(({ id }) => id);
    open([
      {
        id: "card",
        boardId,
        kind: "storyboard",
        target: { kind: "storyboard", id: boardId },
        label: "card",
        text: "",
        x: 800,
        y: 100,
        width: 200,
        height: 120,
        zIndex: 1,
      },
    ]);
    expect(shown("card").style).toHaveProperty("minHeight", 120);
    act(() =>
      props().onNodesChange([
        { id: "card", type: "dimensions", resizing: true, dimensions: { width: 200, height: 90 } },
      ]),
    );
    expect(shown("card").style).not.toHaveProperty("minHeight");
    expect(shown("card").style).not.toHaveProperty("maxHeight");
  });

  it("stay where they are at the end of a drag that never began (F-393s5-3)", () => {
    const latest = open();
    act(() => props().onNodesChange([to("a", 460)]));
    expect(latest.changes).toBe(0);
    expect(shown("a").position).toEqual({ x: 400, y: 100 });
  });

  it("follow their group while the arrow key is still held", () => {
    const latest = open();
    press("ArrowRight");
    act(() =>
      props().onNodesChange([
        { id: "group", type: "position", position: { x: 20, y: 0 }, dragging: false },
      ]),
    );
    expect(shown("inside").position).toEqual({ x: 60, y: 100 });
    expect(latest.changes).toBe(0);
    release("ArrowRight");
    expect(stored(latest.state)).toEqual({ group: 20, inside: 60, a: 400, b: 600 });
  });

  /** Card a by a click, then card b by Enter: React Flow alone reports the second. */
  function clickOneEnterTheOther() {
    select(["a", true]);
    act(() => props().onNodeClick(null, shown("a")));
    expect(selected()).toEqual(["a"]);
    select(["a", false], ["b", true]);
  }

  it("leave out the card clicked before once another is selected with Enter", () => {
    open();
    clickOneEnterTheOther();
    press("ArrowRight");
    act(() => props().onNodesChange([to("b", 620)]));
    release("ArrowRight");
    expect(selected()).toEqual(["b"]);
  });

  it("are removed by Delete as they are selected, not as they were clicked", () => {
    const latest = open();
    clickOneEnterTheOther();
    press("Delete");
    expect(latest.state.nodes.map(({ id }) => id)).toEqual(["group", "inside", "a"]);
  });

  // Enter reports one card, the frame several.
  it.each([
    ["Enter", ["b"], ["group", "inside", "a"]],
    ["the frame", ["a", "b"], ["group", "inside", "a", "b"]],
  ])("let go of the selected connection when they are selected with %s", (_, cards, left) => {
    const latest = open();
    act(() => props().onEdgeClick(null, { id: "edge" }));
    select(...cards.map((id): [string, boolean] => [id, true]));
    press("Delete");
    expect(latest.state.edges.map(({ id }) => id)).toEqual(["edge"]);
    expect(latest.state.nodes.map(({ id }) => id)).toEqual(left);
  });

  it("stay selected together after a move with the keys, and Delete removes none of them", () => {
    const latest = open();
    select(["a", true], ["b", true]);
    press("ArrowRight");
    act(() => props().onNodesChange([to("a", 420), to("b", 620)]));
    release("ArrowRight");
    expect(selected()).toEqual(["a", "b"]);
    const { state, changes } = latest;
    press("Delete");
    expect(latest).toEqual({ state, changes });
    expect(state.nodes).toHaveLength(4);
  });
});
