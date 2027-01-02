import { describe, expect, it } from "vitest";
import { de } from "../../../../../../locales/de";
import en from "../../../../../../locales/en";
import type { Translate } from "../../../i18n";
import type { FigureState } from "../model";
import {
  applyFigureNodeContext,
  belongsOnFigureBoard,
  combineFigureFlowEdges,
  createFigureFlowNodes,
  createJourneyFlowEdges,
  createRelationshipFlowEdges,
} from "./figureCanvasModel";

const translate = (messages: Record<keyof typeof de, string>) =>
  ((key: keyof typeof de, variables: Record<string, string> = {}) =>
    messages[key].replace(/\{(\w+)\}/g, (_, name: string) => variables[name])) as Translate;
const t = translate(de);

const state: FigureState = {
  nodes: [
    { id: "a", x: 0, y: 0, name: "Ada", type: "person" },
    { id: "b", x: 300, y: 0, name: "Bela", type: "person", pinned: true },
    { id: "c", x: 150, y: 240, name: "Cora", type: "person" },
  ],
  edges: [
    { id: "e1", from: "a", to: "b", label: "Freunde" },
    {
      id: "e2",
      from: "a",
      to: "c",
      label: "Folgt",
      directed: true,
      color: "blue",
      lineStyle: "dotted",
    },
    { id: "e3", from: "b", to: "c", label: "Familie", style: "blood" },
  ],
};

describe("figure canvas model", () => {
  it("keeps node persistence flags in the flow projection", () => {
    const nodes = createFigureFlowNodes(state.nodes, t);

    expect(nodes.map((node) => node.position)).toEqual([
      { x: 0, y: 0 },
      { x: 300, y: 0 },
      { x: 150, y: 240 },
    ]);
    expect(nodes[1].draggable).toBe(false);

    const withGuests = applyFigureNodeContext(
      nodes,
      [],
      null,
      new Map([["c", [state.nodes[0], state.nodes[1]]]]),
    );
    expect(withGuests[2].data.guests.map((guest) => guest.id)).toEqual(["a", "b"]);
  });

  it("projects every relationship and hides only relationship edges when requested", () => {
    const relationships = createRelationshipFlowEdges(state, [], null);

    expect(relationships.map((edge) => edge.id)).toEqual(["e1", "e2", "e3"]);
    expect(relationships[1]).toMatchObject({
      data: { kind: "relationship" },
      source: "a",
      target: "c",
      sourceHandle: "out",
      targetHandle: "in",
      selected: false,
      className:
        "graph-relationship-edge edge-line-dotted edge-dotted edge-directed edge-color-blue",
      type: "graphRelationship",
      ariaLabel: "Ada → Cora — Folgt",
      labelBgStyle: { fill: "var(--graph-edge-label-bg)" },
      labelStyle: { fill: "var(--graph-edge-label-text)" },
      labelBgPadding: [5, 2],
      labelBgBorderRadius: 4,
      markerEnd: {
        type: "arrowclosed",
        color: "var(--graph-edge-color-blue)",
      },
    });
    expect(relationships[2]).toMatchObject({
      data: { kind: "relationship", labelBadges: ["kinship"] },
      className: expect.stringContaining("edge-line-solid"),
      ariaLabel: "Bela ↔ Cora — Familie · Kinship",
    });
    expect(relationships[2].animated).toBeUndefined();
    expect(relationships[0].selected).toBe(false);
    expect(combineFigureFlowEdges(relationships, [], false)).toEqual([]);
    expect(combineFigureFlowEdges(relationships, [], true)).toHaveLength(3);
  });

  it("gives one empty list for every figure without a journey (F-393s6-1)", () => {
    const journeyOf = (selected: FigureState["nodes"][number]) =>
      createJourneyFlowEdges({
        state,
        selected,
        timeline: [],
        presence: [],
        activeMomentId: null,
        journeyOverlayOpen: true,
        t,
      });
    expect(journeyOf(state.nodes[0])).toEqual([]);
    expect(journeyOf(state.nodes[1])).toBe(journeyOf(state.nodes[0]));
  });

  it("reads legacy gold style as color only until an explicit color is stored", () => {
    const legacy = createRelationshipFlowEdges(
      { ...state, edges: [{ id: "legacy", from: "a", to: "b", style: "gold" }] },
      [],
      null,
    )[0];
    const explicitAuto = createRelationshipFlowEdges(
      {
        ...state,
        edges: [{ id: "modern", from: "a", to: "b", style: "gold", color: "auto" }],
      },
      [],
      null,
    )[0];

    expect(legacy.className).toContain("edge-color-gold");
    expect(legacy.labelBgStyle).toMatchObject({ stroke: "var(--graph-edge-color-gold)" });
    expect(explicitAuto.className).toContain("edge-color-auto");
    expect(explicitAuto.labelBgStyle).toMatchObject({
      stroke: "var(--graph-edge-undirected-stroke)",
    });
  });
});

describe("belongsOnFigureBoard", () => {
  const world: FigureState = {
    nodes: [
      { id: "mara", x: 0, y: 0, name: "Mara", type: "person" },
      { id: "hafen", x: 200, y: 0, name: "Hafen", type: "ort" },
      { id: "karte", x: 0, y: 200, name: "Nordhafen", type: "ort", mapImageId: "bild-1" },
    ],
    edges: [],
  };

  it("names every card by its kind and name, for the marker it is from afar (F-393s4-2)", () => {
    const [mara] = createFigureFlowNodes(
      [{ id: "mara", x: 0, y: 0, name: "Mara", type: "person", label: "Lotsin" }],
      t,
    );
    expect(mara.ariaLabel).toBe("Lotsin: Mara");
    expect(createFigureFlowNodes(world.nodes, t)[1].ariaLabel).toBe("Ort: Hafen");
  });

  it.each([
    ["Figur: Ohne Titel", t],
    ["Character: Untitled", translate(en)],
  ])("names a card without a name as the list does: %s (F-393s5-4)", (label, language) => {
    const [card] = createFigureFlowNodes(
      [{ id: "new", x: 0, y: 0, name: "", type: "person" }],
      language,
    );
    expect(card.ariaLabel).toBe(label);
  });

  it("stacks a favourite above ordinary elements, whatever order they were made in", () => {
    const nodes = createFigureFlowNodes(
      [
        { id: "fav", x: 0, y: 0, name: "Libelle", type: "ort", important: true },
        { id: "later", x: 0, y: 0, name: "Später", type: "ort" },
      ],
      t,
    );

    expect(nodes.map((node) => node.zIndex)).toEqual([4, 0]);
  });

  it("leaves a map out, because it is the sheet and not an element of the world", () => {
    expect(belongsOnFigureBoard(world.nodes[2])).toBe(false);
    expect(createFigureFlowNodes(world.nodes, t).map((node) => node.id)).toEqual(["mara", "hafen"]);
  });

  it("leaves an ordinary place standing", () => {
    expect(belongsOnFigureBoard(world.nodes[1])).toBe(true);
  });

  it("changes nothing in the document -- the filtering happens when drawing", () => {
    createFigureFlowNodes(world.nodes, t);

    expect(world.nodes).toHaveLength(3);
  });
});
