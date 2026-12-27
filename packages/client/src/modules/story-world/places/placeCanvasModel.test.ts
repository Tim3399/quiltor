import { describe, expect, it } from "vitest";
import { de } from "../../../../../../locales/de";
import type { Translate } from "../../../i18n";
import type { FigureNode } from "../model";
import {
  createMeasurementPoints,
  createMeasurePointNodes,
  createPinNodes,
  createPlaceFlowNodes,
  createPlaceMapNodes,
  type LivePositions,
  mapBoxPatch,
  measureClickTarget,
  PLACE_PIN_SCREEN_SIZES,
  placePinSize,
} from "./placeCanvasModel";

const t = ((key: keyof typeof de, variables?: Record<string, string | number>) => {
  let value: string = de[key];
  for (const [name, replacement] of Object.entries(variables ?? {})) {
    value = value.replace(`{${name}}`, String(replacement));
  }
  return value;
}) as Translate;

const places: FigureNode[] = [
  { id: "a", x: 1, y: 2, mapX: 10, mapY: 20, name: "A", type: "ort" },
  { id: "b", x: 3, y: 4, name: "B", type: "ort", pinned: true, important: true },
];

describe("place canvas model", () => {
  it("projects persisted map coordinates, lock/favorite data and semantic LOD", () => {
    const nodes = createPlaceFlowNodes({
      nodes: places,
      onOpenLevel: () => {},
      onExpandMap: () => {},
      sourceUrl: (id: string) => `/api/place-map?id=${id}`,
      places,
      measuring: false,
      measureSelection: [],
      zoomTier: "overview",
      viewportZoom: 0.2,
      t,
    });

    // A favourite is stacked above ordinary places, whatever order they were made in (T-129).
    expect(nodes.map((node) => node.zIndex)).toEqual([0, 4]);
    expect(nodes[0]).toMatchObject({
      position: { x: 10, y: 20 },
      ariaLabel: "Ort: A",
      ariaRole: "group",
      data: { zoomTier: "overview", zoom: 0.2 },
    });
    // Unlocked says nothing: a node claiming to be draggable overrides the
    // surface's own interactivity switch, so only the locked one spells it out.
    expect(nodes[0].draggable).toBeUndefined();
    expect(nodes[1]).toMatchObject({
      position: { x: 3, y: 4 },
      draggable: false,
      data: { place: { important: true, pinned: true } },
    });
  });

  it("does not stack a favourite that stands on a place map, as a pin or as a card", () => {
    const standing = (id: string, placeDisplay?: "pin"): FigureNode => ({
      id,
      x: 0,
      y: 0,
      mapU: 0.5,
      mapV: 0.5,
      parentPlaceId: "map",
      name: id,
      type: "ort",
      important: true,
      ...(placeDisplay ? { placeDisplay } : {}),
    });
    const onMap = [standing("pin", "pin"), standing("card")];
    const nodes = createPlaceFlowNodes({
      nodes: onMap,
      places: onMap,
      host: { x: 0, y: 0, width: 800, height: 400 },
      onOpenLevel: () => {},
      onExpandMap: () => {},
      sourceUrl: (id: string) => `/api/place-map?id=${id}`,
      measuring: false,
      measureSelection: [],
      zoomTier: "detail",
      viewportZoom: 1,
      t,
    });

    expect(nodes.map((node) => node.zIndex)).toEqual([0, 0]);
    // The mark the stylesheet leaves out of the hover lift.
    expect(nodes.map((node) => node.className)).toEqual(["place-on-map", "place-on-map"]);
  });

  it("marks a place that stands on no map neither way, so the favourite rule applies", () => {
    const [node] = createPlaceFlowNodes({
      nodes: [places[1]],
      places: [places[1]],
      onOpenLevel: () => {},
      onExpandMap: () => {},
      sourceUrl: (id: string) => `/api/place-map?id=${id}`,
      measuring: false,
      measureSelection: [],
      zoomTier: "overview",
      viewportZoom: 0.2,
      t,
    });

    expect(node.zIndex).toBe(4);
    expect(node.className).toBeUndefined();
  });

  it("marks exactly the first measurement selection", () => {
    const nodes = createPlaceFlowNodes({
      nodes: places,
      onOpenLevel: () => {},
      onExpandMap: () => {},
      sourceUrl: (id: string) => `/api/place-map?id=${id}`,
      places,
      measuring: true,
      measureSelection: ["b"],
      zoomTier: "detail",
      viewportZoom: 1,
      t,
    });

    expect(nodes.map((node) => node.data.measureStart)).toEqual([false, true]);
  });

  it("keeps a persistent pin's tip at the place anchor with fixed screen dimensions", () => {
    const place: FigureNode = {
      id: "pin",
      x: 0,
      y: 0,
      mapU: 0.25,
      mapV: 0.75,
      parentPlaceId: "map",
      name: "Nordtor",
      type: "ort",
      placeDisplay: "pin",
    };
    const nodes = createPlaceFlowNodes({
      nodes: [place],
      places: [place],
      host: { x: 100, y: 200, width: 800, height: 400 },
      onOpenLevel: () => {},
      onExpandMap: () => {},
      sourceUrl: (id: string) => `/api/place-map?id=${id}`,
      measuring: false,
      measureSelection: [],
      zoomTier: "detail",
      viewportZoom: 0.5,
      t,
    });

    expect(nodes[0]).toMatchObject({
      position: { x: 300, y: 500 },
      origin: [0.5, 1],
      width: 312,
      height: 116,
      data: { pin: true },
    });
    expect(place).toMatchObject({ mapU: 0.25, mapV: 0.75, parentPlaceId: "map" });
  });

  it("gives every persistent-pin LOD an explicit smaller screen footprint", () => {
    expect(PLACE_PIN_SCREEN_SIZES).toEqual({
      detail: { width: 156, height: 58 },
      compact: { width: 112, height: 54 },
      overview: { width: 32, height: 36 },
    });
    expect(placePinSize("detail", 0.5)).toEqual({ width: 312, height: 116 });
    expect(placePinSize("compact", 0.5)).toEqual({ width: 224, height: 108 });
    expect(placePinSize("overview", 0.5)).toEqual({ width: 64, height: 72 });
  });

  it("renders a stored pin preference as a card while the place has a map image", () => {
    const place: FigureNode = {
      id: "map-card",
      x: 10,
      y: 20,
      name: "Atlas",
      type: "ort",
      placeDisplay: "pin",
      mapImageId: "image",
    };
    const [node] = createPlaceFlowNodes({
      nodes: [place],
      places: [place],
      onOpenLevel: () => {},
      onExpandMap: () => {},
      sourceUrl: (id: string) => `/api/place-map?id=${id}`,
      measuring: false,
      measureSelection: [],
      zoomTier: "detail",
      viewportZoom: 1,
      t,
    });

    expect(node.data.pin).toBe(false);
    expect(node.width).toBeUndefined();
    expect(node.height).toBeUndefined();
  });
});

describe("a map laid out on the level", () => {
  const map: FigureNode = {
    id: "m",
    x: 0,
    y: 0,
    mapX: 100,
    mapY: 200,
    name: "Weltkarte",
    type: "ort",
    mapImageId: "sha",
    mapExpanded: true,
    mapWidth: 800,
    mapHeight: 600,
  };

  const build = (overrides: Partial<Parameters<typeof createPlaceMapNodes>[0]> = {}) =>
    createPlaceMapNodes({
      places: [map],
      sourceUrl: (id: string) => `/api/place-map?id=${id}`,
      onResize: () => {},
      onResizeLive: () => {},
      onCropDraft: () => {},
      onCropCommit: () => {},
      cropOverride: null,
      adjustingId: undefined,
      liveSize: null,
      livePositions: new Map(),
      gridSize: 48,
      zoom: 1,
      picturesVisible: true,
      gridVisible: true,
      ...overrides,
    });

  it("stands where the level remembers it", () => {
    expect(build()[0].position).toEqual({ x: 100, y: 200 });
  });

  it("follows the pointer while a drag is running", () => {
    // Without this the map would sit still through the whole gesture and appear
    // at its new place the moment the pointer is let go: React Flow reports the
    // movement as a change, and a derived node is not in the list those changes
    // are applied to.
    const nodes = build({ livePositions: new Map([["m", { x: 340, y: 90 }]]) });
    expect(nodes[0].position).toEqual({ x: 340, y: 90 });
  });

  it("ignores a drag that belongs to a different map", () => {
    const nodes = build({ livePositions: new Map([["other", { x: 340, y: 90 }]]) });
    expect(nodes[0].position).toEqual({ x: 100, y: 200 });
  });

  it("follows a resize handle the same way", () => {
    const nodes = build({ liveSize: { id: "m", x: 100, y: 200, width: 1200, height: 900 } });
    expect(nodes[0]).toMatchObject({ width: 1200, height: 900 });
  });

  it("carries its own size as measured, so a resize begun on a rebuilt node has a ratio", () => {
    // React Flow's resizer takes its start size and aspect ratio from `measured` only, and a
    // rebuilt node has none until it is measured again: a corner drag begun in that window
    // divided 0 by 0 and wrote NaN into the frame, which the save then refused (T-79).
    expect(build()[0].measured).toEqual({ width: 800, height: 600 });
    const [live] = build({ liveSize: { id: "m", x: 100, y: 200, width: 1200, height: 900 } });
    expect(live.measured).toEqual({ width: 1200, height: 900 });
  });

  it("moves the origin with a left or top grip, so the opposite edge stays put", () => {
    // Dragging the left grip 60 units outward: the right edge (100 + 800) must
    // stay at 900, which only holds when the origin follows the width.
    const [left] = build({ liveSize: { id: "m", x: 40, y: 200, width: 860, height: 600 } });
    expect(left.position.x + (left.width ?? 0)).toBe(900);
    const [top] = build({ liveSize: { id: "m", x: 100, y: 150, width: 800, height: 650 } });
    expect(top.position.y + (top.height ?? 0)).toBe(800);
  });

  it("writes the origin down with the size when a resize ends", () => {
    expect(mapBoxPatch({ x: 40, y: 150, width: 860, height: 650 })).toEqual({
      mapX: 40,
      mapY: 150,
      mapWidth: 860,
      mapHeight: 650,
    });
  });
});

describe("what a distance can be taken to", () => {
  const card = (id: string, name: string, x: number, y: number) =>
    ({ id, position: { x, y }, data: { place: { id, name } } }) as Parameters<
      typeof createMeasurementPoints
    >[0][number];

  const map: FigureNode = {
    id: "welt",
    x: 0,
    y: 0,
    mapX: 100,
    mapY: 200,
    name: "Weltkarte",
    type: "ort",
    mapImageId: "sha",
    mapExpanded: true,
    mapWidth: 800,
    mapHeight: 400,
  };

  it("counts the places standing on a map, not only the ones beside it", () => {
    // A place on a laid-out map belongs to that map's own level while being
    // drawn here. Leaving those out made the things most obviously on the
    // surface the only ones that could not be measured.
    const points = createMeasurementPoints(
      [card("a", "Hafen", 10, 20), card("b", "Turm", 40, 60)],
      [],
    );
    expect(points).toEqual([
      { id: "a", name: "Hafen", mapX: 10, mapY: 20 },
      { id: "b", name: "Turm", mapX: 40, mapY: 60 },
    ]);
  });

  it("takes a map at its middle", () => {
    expect(createMeasurementPoints([], [map])).toEqual([
      { id: "welt", name: "Weltkarte", mapX: 500, mapY: 400 },
    ]);
  });

  it("puts cards and maps in one list, so any pair can be measured", () => {
    const points = createMeasurementPoints([card("a", "Hafen", 10, 20)], [map]);
    expect(points.map((point) => point.id)).toEqual(["a", "welt"]);
  });
});

describe("a card standing on a map", () => {
  const map: FigureNode = {
    id: "welt",
    x: 0,
    y: 0,
    mapX: 0,
    mapY: 0,
    name: "Weltkarte",
    type: "ort",
    mapImageId: "sha",
    mapExpanded: true,
    mapWidth: 1000,
    mapHeight: 500,
  };
  const pin: FigureNode = {
    id: "rom",
    x: 0,
    y: 0,
    name: "Rom",
    type: "ort",
    parentPlaceId: "welt",
    mapU: 0.5,
    mapV: 0.5,
  };

  const build = (livePositions?: LivePositions) =>
    createPinNodes({
      nodes: [map, pin],
      maps: [map],
      measuring: false,
      measureSelection: [],
      onOpenLevel: () => {},
      onExpandMap: () => {},
      sourceUrl: (id: string) => `/api/place-map?id=${id}`,
      livePositions,
      zoomTier: "detail",
      viewportZoom: 1,
      t,
    });

  it("stands where its anchor puts it on the map", () => {
    expect(build()[0].position).toEqual({ x: 500, y: 250 });
  });

  it("follows the pointer while it is being dragged", () => {
    // It is derived from the map's anchor rather than held in the flow's own
    // list, so the movement React Flow reports has nothing to be applied to --
    // without this the card sits still and appears elsewhere on release.
    expect(build(new Map([["rom", { x: 120, y: 40 }]]))[0].position).toEqual({ x: 120, y: 40 });
  });

  it("ignores a drag that belongs to something else", () => {
    expect(build(new Map([["welt", { x: 120, y: 40 }]]))[0].position).toEqual({ x: 500, y: 250 });
  });
});

describe("what a click means while measuring", () => {
  it("takes a click on a map or on the level's picture as a free point", () => {
    expect(measureClickTarget("placeMap", "nordhafen")).toBe("point");
    expect(measureClickTarget("placeGround", "ground:nordhafen")).toBe("point");
  });

  it("takes a click on a card or pin as the place itself", () => {
    expect(measureClickTarget("place", "salzmarkt")).toBe("place");
    expect(measureClickTarget("placePin", "salzmarkt")).toBe("place");
  });

  it("ignores a click on a point that is already set", () => {
    expect(measureClickTarget("measurePoint", "measure-point:0")).toBe("none");
    expect(measureClickTarget("placeMap", "measure-point:1")).toBe("none");
  });

  it("draws free points as fixed helpers that nothing can pick up", () => {
    const nodes = createMeasurePointNodes([
      { x: 10, y: 20 },
      { x: 30, y: 40 },
    ]);
    expect(nodes).toEqual([
      expect.objectContaining({
        id: "measure-point:0",
        type: "measurePoint",
        position: { x: 10, y: 20 },
        draggable: false,
        selectable: false,
        focusable: false,
        deletable: false,
      }),
      expect.objectContaining({ id: "measure-point:1", position: { x: 30, y: 40 } }),
    ]);
  });
});
