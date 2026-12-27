import { describe, expect, it } from "vitest";
import type { WorldReferenceCandidate } from "../world-references";
import type { StoryboardGroupNode, StoryboardNode, StoryboardReferenceNode } from "./model";
import {
  candidateForDragValue,
  candidateNode,
  canMoveStoryboardNodeInLayer,
  connectedStoryboardEdge,
  groupNode,
  insertStoryboardNodeAtLayerFront,
  keepMeasuredFlowNodes,
  liftHeightBounds,
  moveStoryboardNodeInLayer,
  moveStoryboardNodes,
  noteNode,
  referenceDragValue,
  STORYBOARD_NODE_DRAG_MIME,
  STORYBOARD_REFERENCE_DRAG_MIME,
  storyboardCardKind,
  storyboardFlowEdge,
  storyboardFlowNode,
  storyboardGroupMemberIds,
  storyboardNodeDragValue,
  storyboardNodeKindForDragValue,
  updateStoryboardNodeNote,
} from "./storyboardCanvasModel";

const entity: WorldReferenceCandidate = {
  id: "entity:ada",
  target: { kind: "entity", id: "ada" },
  label: "Ada",
  detail: "Figur",
  keywords: [],
  workspace: "figures",
  cardKind: "person",
};

const board: WorldReferenceCandidate = {
  id: "storyboard:second",
  target: { kind: "storyboard", id: "second" },
  label: "Zweiter Akt",
  detail: "Storyboard",
  keywords: [],
  workspace: "storyboard",
  cardKind: "storyboard",
};

const group: StoryboardGroupNode = {
  id: "group",
  boardId: "main",
  kind: "group",
  x: 100,
  y: 100,
  width: 500,
  height: 360,
  label: "Akt eins",
};

const groupedNodes: StoryboardNode[] = [
  group,
  {
    id: "inside",
    boardId: "main",
    kind: "note",
    x: 120,
    y: 130,
    width: 100,
    height: 80,
    text: "Innen",
  },
  {
    id: "on-boundary",
    boardId: "main",
    kind: "reference",
    x: 360,
    y: 250,
    target: { kind: "entity", id: "ada" },
  },
  {
    id: "partly-outside",
    boardId: "main",
    kind: "note",
    x: 550,
    y: 130,
    width: 100,
    height: 80,
    text: "Nur teilweise innen",
  },
  {
    id: "nested-group",
    boardId: "main",
    kind: "group",
    x: 140,
    y: 140,
    width: 120,
    height: 100,
    label: "Andere Gruppe",
  },
  {
    id: "nested-child",
    boardId: "main",
    kind: "note",
    x: 160,
    y: 160,
    width: 40,
    height: 40,
    text: "In der Untergruppe",
  },
  {
    id: "other-board",
    boardId: "other",
    kind: "note",
    x: 120,
    y: 130,
    width: 100,
    height: 80,
    text: "Anderes Board",
  },
];

describe("storyboard canvas model", () => {
  it.each(["person", "tier", "ort", "organisation", "objekt", "konzept"] as const)(
    "resolves a live %s world kind instead of persisting a generic reference color",
    (cardKind) => {
      const target =
        cardKind === "ort"
          ? ({ kind: "place", id: "world-item" } as const)
          : ({ kind: "entity", id: "world-item" } as const);
      const reference: StoryboardNode = {
        id: "reference",
        boardId: "main",
        kind: "reference",
        x: 0,
        y: 0,
        target,
      };
      const candidate: WorldReferenceCandidate = {
        id: `${target.kind}:${target.id}`,
        target,
        label: "World item",
        detail: "",
        keywords: [],
        workspace: cardKind === "ort" ? "places" : "figures",
        cardKind,
      };

      expect(storyboardCardKind(reference, [candidate])).toBe(cardKind);
    },
  );

  it("uses semantic fallbacks and never pretends an unresolved entity is a person", () => {
    const reference = (target: StoryboardReferenceNode["target"]): StoryboardNode => ({
      id: `reference-${target.kind}`,
      boardId: "main",
      kind: "reference",
      x: 0,
      y: 0,
      target,
    });

    expect(storyboardCardKind(reference({ kind: "entity", id: "missing" }))).toBe("reference");
    expect(storyboardCardKind(reference({ kind: "place", id: "missing" }))).toBe("ort");
    expect(storyboardCardKind(reference({ kind: "chapter", id: "missing" }))).toBe("chapter");
    expect(storyboardCardKind(reference({ kind: "timeline", id: "missing" }))).toBe("timeline");
    expect(storyboardCardKind(noteNode("main", { x: 0, y: 0 }, []))).toBe("note");
    expect(storyboardCardKind(group)).toBe("group");
    expect(
      storyboardCardKind({
        id: "board-reference",
        boardId: "main",
        kind: "storyboard",
        x: 0,
        y: 0,
        target: { kind: "storyboard", id: "second" },
      }),
    ).toBe("storyboard");
  });
  it("creates author-owned empty note cards and globally unique node ids", () => {
    const first = noteNode("main", { x: 20, y: 40 }, []);
    const second = groupNode("other", { x: 60, y: 80 }, [first.id], "Gruppe");

    expect(first).toMatchObject({ boardId: "main", kind: "note", text: "" });
    expect(first.noteReferences).toEqual([]);
    expect(second.id).not.toBe(first.id);
    expect(second).toMatchObject({
      boardId: "other",
      kind: "group",
      label: "Gruppe",
      text: "",
      noteReferences: [],
    });
  });

  it("maps world and board candidates onto their lossless node kinds", () => {
    const reference = candidateNode("main", { x: 0, y: 0 }, [], entity);
    expect(reference).toMatchObject({
      kind: "reference",
      target: entity.target,
      label: "Ada",
    });
    // A reference card shows its element's note and carries none of its own (T-177).
    expect(reference).not.toHaveProperty("text");
    expect(reference).not.toHaveProperty("noteReferences");
    expect(reference).not.toHaveProperty("noteMarks");
    expect(candidateNode("main", { x: 0, y: 0 }, [], board)).toMatchObject({
      kind: "storyboard",
      target: board.target,
      label: "Zweiter Akt",
      text: "",
      noteReferences: [],
    });
  });

  it("creates directed and undirected connections from their deliberate handles", () => {
    const nodes = [
      noteNode("main", { x: 0, y: 0 }, []),
      noteNode("main", { x: 100, y: 0 }, []),
      noteNode("other", { x: 0, y: 0 }, []),
    ];
    const directedConnection = {
      source: nodes[0].id,
      target: nodes[1].id,
      sourceHandle: "out",
      targetHandle: "in",
    };
    const directed = connectedStoryboardEdge("main", directedConnection, nodes, []);

    expect(directed).toMatchObject({
      boardId: "main",
      sourceNodeId: nodes[0].id,
      targetNodeId: nodes[1].id,
      directed: true,
    });

    const undirectedConnection = {
      ...directedConnection,
      sourceHandle: "neutral-bottom",
      targetHandle: "neutral-top",
    };
    const undirected = connectedStoryboardEdge(
      "main",
      undirectedConnection,
      nodes,
      directed ? [directed] : [],
    );
    expect(undirected).toMatchObject({
      sourceNodeId: nodes[0].id,
      targetNodeId: nodes[1].id,
      directed: false,
    });

    expect(
      connectedStoryboardEdge("main", directedConnection, nodes, directed ? [directed] : []),
    ).toBeNull();
    expect(
      connectedStoryboardEdge(
        "main",
        {
          ...directedConnection,
          source: nodes[1].id,
          target: nodes[0].id,
        },
        nodes,
        directed ? [directed] : [],
      ),
    ).toMatchObject({
      sourceNodeId: nodes[1].id,
      targetNodeId: nodes[0].id,
      directed: true,
    });
    expect(
      connectedStoryboardEdge(
        "main",
        {
          ...undirectedConnection,
          source: nodes[1].id,
          target: nodes[0].id,
        },
        nodes,
        undirected ? [undirected] : [],
      ),
    ).toBeNull();
    expect(
      connectedStoryboardEdge(
        "main",
        {
          source: nodes[0].id,
          target: nodes[2].id,
          sourceHandle: "out",
          targetHandle: "in",
        },
        nodes,
        [],
      ),
    ).toBeNull();
    expect(
      connectedStoryboardEdge(
        "main",
        {
          source: nodes[0].id,
          target: nodes[0].id,
          sourceHandle: "out",
          targetHandle: "in",
        },
        nodes,
        [],
      ),
    ).toBeNull();
    expect(
      connectedStoryboardEdge(
        "main",
        {
          ...directedConnection,
          sourceHandle: "out",
          targetHandle: "neutral-top",
        },
        nodes,
        [],
      ),
    ).toBeNull();
  });

  it("projects labels, smooth-step geometry, direction classes, handles, and arrow markers", () => {
    const nodes: StoryboardNode[] = [
      { ...noteNode("main", { x: 0, y: 0 }, []), id: "top" },
      { ...noteNode("main", { x: 0, y: 160 }, []), id: "bottom" },
    ];
    const base = {
      id: "edge",
      boardId: "main",
      sourceNodeId: "top",
      targetNodeId: "bottom",
      label: "Auslöser",
    };

    expect(storyboardFlowEdge(base, nodes)).toMatchObject({
      type: "graphRelationship",
      sourceHandle: "neutral-bottom",
      targetHandle: "neutral-top",
      label: "Auslöser",
      ariaLabel: "top ↔ bottom — Auslöser",
      className:
        "graph-relationship-edge edge-line-solid edge-solid edge-undirected edge-color-auto",
      labelBgStyle: { fill: "var(--graph-edge-label-bg)" },
      labelStyle: { fill: "var(--graph-edge-label-text)" },
      markerEnd: undefined,
    });
    expect(
      storyboardFlowEdge({ ...base, directed: true, color: "rose" as const }, nodes),
    ).toMatchObject({
      type: "graphRelationship",
      sourceHandle: "out",
      targetHandle: "in",
      label: "Auslöser",
      ariaLabel: "top → bottom — Auslöser",
      className: "graph-relationship-edge edge-line-solid edge-solid edge-directed edge-color-rose",
      markerEnd: {
        type: "arrowclosed",
        color: "var(--graph-edge-color-rose)",
      },
    });
  });

  it("round-trips the stable world-reference drag value", () => {
    const value = referenceDragValue(entity);

    expect(value).toBe("entity:ada");
    expect(candidateForDragValue([board, entity], value)).toBe(entity);
    expect(candidateForDragValue([entity], "entity:missing")).toBeUndefined();
  });

  it("round-trips the stable Storyboard note drag contract independently of references", () => {
    const value = storyboardNodeDragValue("note");

    expect(STORYBOARD_NODE_DRAG_MIME).toBe("application/x-quiltor-storyboard-node");
    expect(STORYBOARD_NODE_DRAG_MIME).not.toBe(STORYBOARD_REFERENCE_DRAG_MIME);
    expect(value).toBe('{"kind":"note"}');
    expect(storyboardNodeKindForDragValue(value)).toBe("note");
    expect(storyboardNodeKindForDragValue('{"kind":"note","future":true}')).toBe("note");
  });

  it.each([
    "",
    "note",
    '"note"',
    "42",
    "true",
    "null",
    "[]",
    "{}",
    '{"kind":null}',
    '{"kind":"reference"}',
    '{"kind":"note"',
  ])("safely ignores an unknown or invalid Storyboard node drag payload: %s", (value) => {
    expect(storyboardNodeKindForDragValue(value)).toBeNull();
  });

  it("lets React Flow drag a card from every non-interactive surface", () => {
    const flowNode = storyboardFlowNode(noteNode("main", { x: 20, y: 40 }, []), {
      onPatch: () => undefined,
      onNoteChange: () => undefined,
      onOpenReference: () => undefined,
      onOpenBoard: () => undefined,
    });

    expect(flowNode.dragHandle).toBeUndefined();
  });

  it("updates note text and references on every node kind without touching its identity", () => {
    const noteReference = {
      id: "ref-ada",
      target: { kind: "entity" as const, id: "ada" },
      from: 0,
      to: 3,
      surface: "Ada",
    };
    const nodes: StoryboardNode[] = [
      noteNode("main", { x: 0, y: 0 }, []),
      candidateNode("main", { x: 20, y: 0 }, [], entity),
      candidateNode("main", { x: 40, y: 0 }, [], board),
      groupNode("main", { x: 60, y: 0 }, [], "Gruppe"),
    ];

    for (const node of nodes) {
      const updated = updateStoryboardNodeNote(
        nodes,
        node.id,
        "Ada",
        [noteReference],
        [{ from: 0, to: 3, kind: "bold" }],
      );
      expect(updated.find((candidate) => candidate.id === node.id)).toMatchObject({
        id: node.id,
        kind: node.kind,
        text: "Ada",
        noteReferences: [noteReference],
        noteMarks: [{ from: 0, to: 3, kind: "bold" }],
      });
      expect(updated.filter((candidate) => candidate.id !== node.id)).toEqual(
        nodes.filter((candidate) => candidate.id !== node.id),
      );
    }

    expect(updateStoryboardNodeNote(nodes, "missing", "Ada", [], [])).toBe(nodes);
  });

  it("treats every same-board node fully inside a group as a member", () => {
    expect(storyboardGroupMemberIds(group, groupedNodes)).toEqual([
      "inside",
      "on-boundary",
      "nested-group",
      "nested-child",
    ]);
  });

  it("keeps explicit legacy dimensions consistent for rendering and group membership", () => {
    const legacyGroup: StoryboardGroupNode = {
      id: "legacy-group",
      boardId: "main",
      kind: "group",
      x: 0,
      y: 0,
      width: 300,
      height: 180,
      label: "Legacy",
    };
    const legacyReference: StoryboardNode = {
      id: "legacy-reference",
      boardId: "main",
      kind: "reference",
      x: 20,
      y: 40,
      width: 240,
      height: 120,
      target: { kind: "entity", id: "ada" },
    };
    const context = {
      onPatch: () => undefined,
      onNoteChange: () => undefined,
      onOpenReference: () => undefined,
      onOpenBoard: () => undefined,
    };

    expect(storyboardGroupMemberIds(legacyGroup, [legacyGroup, legacyReference])).toEqual([
      legacyReference.id,
    ]);
    expect(storyboardFlowNode(legacyReference, context).style).toMatchObject({
      width: 240,
      // A reference card's stored height is its floor; it grows with its note (T-373).
      minHeight: 120,
      maxHeight: 600,
    });

    const sizeLessReference: StoryboardNode = {
      id: "default-reference",
      boardId: "main",
      kind: "reference",
      x: 20,
      y: 40,
      target: { kind: "entity", id: "ada" },
    };
    expect(storyboardFlowNode(sizeLessReference, context).style).toMatchObject({
      width: 240,
      minHeight: 210,
    });
    expect(storyboardGroupMemberIds(legacyGroup, [legacyGroup, sizeLessReference])).toEqual([]);
  });

  it("keeps a card in its frame by the stored size, however high its note makes it (T-373)", () => {
    const frame: StoryboardGroupNode = {
      id: "frame",
      boardId: "main",
      kind: "group",
      x: 0,
      y: 0,
      width: 300,
      height: 300,
      label: "Rahmen",
    };
    const card: StoryboardNode = {
      id: "card",
      boardId: "main",
      kind: "reference",
      x: 20,
      y: 20,
      width: 240,
      height: 210,
      target: { kind: "entity", id: "ada" },
    };
    // Drawn at 360px it would reach past the frame's 300px: what is drawn does not count.
    const grown = { ...card, measured: { width: 240, height: 360 } };
    expect(storyboardGroupMemberIds(frame, [frame, grown])).toEqual(["card"]);
    expect(moveStoryboardNodes([frame, grown], new Map([["frame", { x: 10, y: 0 }]]))[1].x).toBe(
      30,
    );
  });

  it("lets a card being resized follow the pointer, and no other (T-373)", () => {
    const context = {
      onPatch: () => undefined,
      onNoteChange: () => undefined,
      onOpenReference: () => undefined,
      onOpenBoard: () => undefined,
    };
    const nodes = ["a", "b"].map((id) =>
      storyboardFlowNode(
        { id, boardId: "main", kind: "reference", x: 0, y: 0, target: { kind: "entity", id } },
        context,
      ),
    );
    expect(nodes[0]).toMatchObject({
      className: "storyboard-flow-node--growing",
      style: { minHeight: 210, maxHeight: 600 },
    });
    const lifted = liftHeightBounds(nodes, [
      { id: "a", type: "dimensions", resizing: true, dimensions: { width: 240, height: 90 } },
    ]);
    expect(lifted[0].style).toMatchObject({ width: 240 });
    expect(lifted[0].style?.minHeight).toBeUndefined();
    expect(lifted[0].style?.maxHeight).toBeUndefined();
    expect(lifted[1]).toBe(nodes[1]);
    // A card React Flow only measured keeps its bounds.
    expect(liftHeightBounds(nodes, [{ id: "a", type: "dimensions" }])).toBe(nodes);
  });

  it("moves a group and all geometric members by one shared delta", () => {
    const moved = moveStoryboardNodes(groupedNodes, new Map([[group.id, { x: 160, y: 70 }]]));
    const position = (id: string) => {
      const node = moved.find((candidate) => candidate.id === id);
      return node ? { x: node.x, y: node.y } : undefined;
    };

    expect(moved).not.toBe(groupedNodes);
    expect(position("group")).toEqual({ x: 160, y: 70 });
    expect(position("inside")).toEqual({ x: 180, y: 100 });
    expect(position("on-boundary")).toEqual({ x: 420, y: 220 });
    expect(position("partly-outside")).toEqual({ x: 550, y: 130 });
    expect(position("nested-group")).toEqual({ x: 200, y: 110 });
    expect(position("nested-child")).toEqual({ x: 220, y: 130 });
    expect(position("other-board")).toEqual({ x: 120, y: 130 });
    expect(groupedNodes[0]).toMatchObject({ x: 100, y: 100 });
  });

  it("moves a nested group's contents when that nested group moves independently", () => {
    const moved = moveStoryboardNodes(
      groupedNodes,
      new Map([
        [
          "nested-group",
          {
            x: 180,
            y: 160,
          },
        ],
      ]),
    );
    const position = (id: string) => {
      const node = moved.find((candidate) => candidate.id === id);
      return node ? { x: node.x, y: node.y } : undefined;
    };

    expect(position("group")).toEqual({ x: 100, y: 100 });
    expect(position("nested-group")).toEqual({ x: 180, y: 160 });
    expect(position("nested-child")).toEqual({ x: 200, y: 180 });
    expect(position("inside")).toEqual({ x: 120, y: 130 });
  });

  it("leaves a card that was moved with its group at its own new place", () => {
    const moved = moveStoryboardNodes(
      groupedNodes,
      new Map([
        [group.id, { x: 160, y: 70 }],
        ["inside", { x: 184, y: 96 }],
      ]),
    );
    const position = (id: string) => {
      const node = moved.find((candidate) => candidate.id === id);
      return node ? { x: node.x, y: node.y } : undefined;
    };
    expect(position("inside")).toEqual({ x: 184, y: 96 });
    expect(position("nested-child")).toEqual({ x: 220, y: 130 });
    expect(moveStoryboardNodes(groupedNodes, new Map([[group.id, { x: 100, y: 100 }]]))).toBe(
      groupedNodes,
    );
  });

  it("moves tied cards one step forward deterministically and compacts their board", () => {
    const nodes: StoryboardNode[] = [
      { ...group, id: "backdrop", zIndex: 40 },
      { ...noteNode("main", { x: 0, y: 0 }, []), id: "first", zIndex: 8 },
      { ...noteNode("main", { x: 20, y: 0 }, []), id: "target", zIndex: 8 },
      { ...noteNode("main", { x: 40, y: 0 }, []), id: "third", zIndex: 8 },
      { ...noteNode("other", { x: 0, y: 0 }, []), id: "other", zIndex: 71 },
    ];

    const moved = moveStoryboardNodeInLayer(nodes, "target", "forward");

    expect(moved.map(({ id, zIndex }) => ({ id, zIndex }))).toEqual([
      { id: "backdrop", zIndex: 0 },
      { id: "first", zIndex: 1 },
      { id: "target", zIndex: 3 },
      { id: "third", zIndex: 2 },
      { id: "other", zIndex: 71 },
    ]);
    expect(moved[4]).toBe(nodes[4]);
  });

  it("orders groups separately behind cards when moving a group backward", () => {
    const nodes: StoryboardNode[] = [
      { ...group, id: "rear-group", zIndex: 12 },
      { ...group, id: "target-group", zIndex: 20 },
      { ...noteNode("main", { x: 0, y: 0 }, []), id: "card", zIndex: -4 },
      { ...noteNode("main", { x: 20, y: 0 }, []), id: "front-card", zIndex: 99 },
    ];

    const moved = moveStoryboardNodeInLayer(nodes, "target-group", "backward");

    expect(moved.map(({ id, zIndex }) => ({ id, zIndex }))).toEqual([
      { id: "rear-group", zIndex: 1 },
      { id: "target-group", zIndex: 0 },
      { id: "card", zIndex: 2 },
      { id: "front-card", zIndex: 3 },
    ]);
  });

  it("returns the identical state at layer boundaries and for unknown nodes", () => {
    const nodes: StoryboardNode[] = [
      { ...group, id: "only-group", zIndex: 30 },
      { ...noteNode("main", { x: 0, y: 0 }, []), id: "back-card", zIndex: 4 },
      { ...noteNode("main", { x: 20, y: 0 }, []), id: "front-card", zIndex: 10 },
    ];

    expect(moveStoryboardNodeInLayer(nodes, "only-group", "forward")).toBe(nodes);
    expect(moveStoryboardNodeInLayer(nodes, "only-group", "backward")).toBe(nodes);
    expect(moveStoryboardNodeInLayer(nodes, "back-card", "backward")).toBe(nodes);
    expect(moveStoryboardNodeInLayer(nodes, "front-card", "forward")).toBe(nodes);
    expect(moveStoryboardNodeInLayer(nodes, "missing", "forward")).toBe(nodes);
  });

  it("reports available card layer moves in both directions without crossing layers or boards", () => {
    const nodes: StoryboardNode[] = [
      { ...group, id: "group", zIndex: 50 },
      { ...noteNode("main", { x: 0, y: 0 }, []), id: "back-card", zIndex: 5 },
      { ...noteNode("main", { x: 20, y: 0 }, []), id: "front-card", zIndex: 5 },
      { ...noteNode("other", { x: 0, y: 0 }, []), id: "other-card", zIndex: 100 },
    ];

    expect(canMoveStoryboardNodeInLayer(nodes, "back-card", "forward")).toBe(true);
    expect(canMoveStoryboardNodeInLayer(nodes, "back-card", "backward")).toBe(false);
    expect(canMoveStoryboardNodeInLayer(nodes, "front-card", "forward")).toBe(false);
    expect(canMoveStoryboardNodeInLayer(nodes, "front-card", "backward")).toBe(true);
  });

  it("reports available group layer moves in both directions and rejects missing nodes", () => {
    const nodes: StoryboardNode[] = [
      { ...group, id: "back-group", zIndex: 2 },
      { ...group, id: "front-group", zIndex: 7 },
      { ...noteNode("main", { x: 0, y: 0 }, []), id: "card", zIndex: 1 },
    ];

    expect(canMoveStoryboardNodeInLayer(nodes, "back-group", "forward")).toBe(true);
    expect(canMoveStoryboardNodeInLayer(nodes, "back-group", "backward")).toBe(false);
    expect(canMoveStoryboardNodeInLayer(nodes, "front-group", "forward")).toBe(false);
    expect(canMoveStoryboardNodeInLayer(nodes, "front-group", "backward")).toBe(true);
    expect(canMoveStoryboardNodeInLayer(nodes, "missing", "forward")).toBe(false);
    expect(canMoveStoryboardNodeInLayer(nodes, "missing", "backward")).toBe(false);
  });

  it("keeps a reordered card stack and inserts new notes and references at its front", () => {
    const otherBoardNode = {
      ...noteNode("other", { x: 0, y: 0 }, []),
      id: "other-board-card",
      zIndex: 91,
    };
    const nodes: StoryboardNode[] = [
      { ...group, id: "group", zIndex: 0 },
      { ...noteNode("main", { x: 0, y: 0 }, []), id: "note", zIndex: 2 },
      { ...candidateNode("main", { x: 20, y: 0 }, [], entity), id: "reference", zIndex: 1 },
      otherBoardNode,
    ];
    const reordered = moveStoryboardNodeInLayer(nodes, "reference", "forward");
    const newNote = { ...noteNode("main", { x: 40, y: 0 }, []), id: "new-note" };
    const withNote = insertStoryboardNodeAtLayerFront(reordered, newNote);
    const newReference = {
      ...candidateNode("main", { x: 60, y: 0 }, [], entity),
      id: "new-reference",
    };
    const withReference = insertStoryboardNodeAtLayerFront(withNote, newReference);

    expect(withReference.map(({ id, zIndex }) => ({ id, zIndex }))).toEqual([
      { id: "group", zIndex: 0 },
      { id: "note", zIndex: 1 },
      { id: "reference", zIndex: 2 },
      { id: "other-board-card", zIndex: 91 },
      { id: "new-note", zIndex: 3 },
      { id: "new-reference", zIndex: 4 },
    ]);
    expect(withReference[3]).toBe(otherBoardNode);
  });

  it("inserts a new group at the front of its group layer while keeping every card above it", () => {
    const nodes: StoryboardNode[] = [
      { ...group, id: "rear-group", zIndex: 10 },
      { ...group, id: "front-group", zIndex: 20 },
      { ...noteNode("main", { x: 0, y: 0 }, []), id: "card", zIndex: -5 },
      { ...noteNode("main", { x: 20, y: 0 }, []), id: "front-card", zIndex: 99 },
    ];
    const newGroup = { ...group, id: "new-group", zIndex: -100 };

    const inserted = insertStoryboardNodeAtLayerFront(nodes, newGroup);

    expect(inserted.map(({ id, zIndex }) => ({ id, zIndex }))).toEqual([
      { id: "rear-group", zIndex: 0 },
      { id: "front-group", zIndex: 1 },
      { id: "card", zIndex: 3 },
      { id: "front-card", zIndex: 4 },
      { id: "new-group", zIndex: 2 },
    ]);
  });
});

describe("replacing the flow nodes", () => {
  const context = {
    onPatch: () => undefined,
    onNoteChange: () => undefined,
    onOpenReference: () => undefined,
    onOpenBoard: () => undefined,
  };
  const note = noteNode("main", { x: 40, y: 40 }, []);

  it("keeps the measured size, so React Flow does not hide the card to measure it again", () => {
    // React Flow renders a node without dimensions with visibility: hidden. The size lives in
    // style only, so a fresh node object without `measured` vanished for a frame on every
    // selection change (T-149).
    const shown = { ...storyboardFlowNode(note, context), measured: { width: 280, height: 210 } };
    const next = { ...storyboardFlowNode(note, context), selected: true };
    const [kept] = keepMeasuredFlowNodes([next], [shown]);
    expect(kept.measured).toEqual({ width: 280, height: 210 });
    expect(kept.selected).toBe(true);
  });

  it("leaves a node that was never measured as it is", () => {
    const next = storyboardFlowNode(note, context);
    expect(keepMeasuredFlowNodes([next], [])[0]).toBe(next);
  });
});
