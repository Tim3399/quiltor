import { getSmoothStepPath, Position } from "@xyflow/react";
import { afterEach, describe, expect, it } from "vitest";
import { distanceToOtherRoutes, distanceToPolyline } from "../../test/routeGeometry";
import {
  type GraphEdgeLabelRequest,
  type GraphEdgeRouteShape,
  type GraphRect,
  graphEdgeLabelMinZoom,
  graphEdgeRouteShape,
  placeGraphEdgeLabels,
  rectsInReach,
  sampleGraphSmoothStepPath,
} from "./edgeLabelPlacement";

describe("label placement on a large board", () => {
  it("scores a label only against the rects its candidates can reach", () => {
    const near = { x: 90, y: -20, width: 40, height: 40 };
    const far = { x: 5000, y: 5000, width: 200, height: 96 };
    const inReach = rectsInReach([{ x: 0, y: -12, width: 220, height: 24 }], [[near, far], []], 8);
    expect(inReach).toEqual([{ x: 82, y: -28, width: 56, height: 56 }]);
  });

  it("places a label the same whether far cards exist or not", () => {
    const request = {
      id: "edge",
      source: { x: 0, y: 0 },
      target: { x: 400, y: 0 },
      idealCenter: { x: 200, y: 0 },
      size: { width: 96, height: 24 },
    };
    const near = [{ x: 170, y: -30, width: 60, height: 60 }];
    const far = Array.from({ length: 200 }, (_, index) => ({
      x: 2000 + index * 220,
      y: 3000,
      width: 200,
      height: 96,
    }));
    expect(placeGraphEdgeLabels([request], [...near, ...far]).get("edge")).toEqual(
      placeGraphEdgeLabels([request], near).get("edge"),
    );
  });
});

const originalViewport = {
  width: Object.getOwnPropertyDescriptor(window, "innerWidth"),
  height: Object.getOwnPropertyDescriptor(window, "innerHeight"),
  devicePixelRatio: Object.getOwnPropertyDescriptor(window, "devicePixelRatio"),
};

afterEach(() => {
  for (const [property, descriptor] of Object.entries({
    innerWidth: originalViewport.width,
    innerHeight: originalViewport.height,
    devicePixelRatio: originalViewport.devicePixelRatio,
  })) {
    if (descriptor) Object.defineProperty(window, property, descriptor);
  }
});

function request(
  id: string,
  overrides: Partial<GraphEdgeLabelRequest> = {},
): GraphEdgeLabelRequest {
  return {
    id,
    source: { x: 0, y: 0 },
    target: { x: 320, y: 0 },
    idealCenter: { x: 160, y: 0 },
    size: { width: 96, height: 24 },
    pathPoints: [
      { x: 0, y: 0 },
      { x: 320, y: 0 },
    ],
    ...overrides,
  };
}

function overlaps(first: GraphRect, second: GraphRect, clearance = 0) {
  return (
    first.x < second.x + second.width + clearance &&
    first.x + first.width + clearance > second.x &&
    first.y < second.y + second.height + clearance &&
    first.y + first.height + clearance > second.y
  );
}

function stablePlacements(placements: ReturnType<typeof placeGraphEdgeLabels>) {
  return [...placements.entries()]
    .sort(([first], [second]) => first.localeCompare(second))
    .map(([id, placement]) => [id, placement] as const);
}

describe("graph edge label placement", () => {
  it("moves a label away from a card that occupies its ideal edge center", () => {
    const card: GraphRect = { x: 108, y: -32, width: 104, height: 64 };
    const placement = placeGraphEdgeLabels([request("edge")], [card], {
      clearance: 10,
      normalStep: 36,
    }).get("edge");

    expect(placement).toBeDefined();
    expect(placement?.candidateIndex).toBeGreaterThan(0);
    expect(placement?.collides).toBe(false);
    expect(overlaps(placement?.bounds as GraphRect, card, 10)).toBe(false);
    expect(placement?.bounds).toEqual({
      x: (placement?.center.x ?? 0) - 48,
      y: (placement?.center.y ?? 0) - 12,
      width: 96,
      height: 24,
    });
  });

  it("keeps a label on the exact sampled Smooth-Step route", () => {
    const pathPoints = sampleGraphSmoothStepPath(
      "M 0 0 L 120 0 Q 132 0 132 12 L 132 188 Q 132 200 144 200 L 320 200",
    );
    const placement = placeGraphEdgeLabels(
      [
        request("routed", {
          target: { x: 320, y: 200 },
          idealCenter: { x: 132, y: 100 },
          pathPoints,
        }),
      ],
      [{ x: 110, y: 70, width: 44, height: 60 }],
    ).get("routed");

    expect(pathPoints.length).toBeGreaterThan(4);
    expect(placement).toBeDefined();
    expect(placement?.pathRatio).toBeGreaterThanOrEqual(0);
    expect(placement?.pathRatio).toBeLessThanOrEqual(1);
    expect(
      distanceToPolyline(placement?.center as { x: number; y: number }, pathPoints),
    ).toBeLessThanOrEqual(0.001);
  });

  it("stays on its route and reports a collision when the complete route is blocked", () => {
    const card: GraphRect = { x: -1_000, y: -1_000, width: 2_000, height: 2_000 };
    const placement = placeGraphEdgeLabels([request("boxed-in")], [card], {
      clearance: 10,
      normalStep: 28,
    }).get("boxed-in");

    expect(placement).toBeDefined();
    expect(placement?.candidateIndex).toBe(0);
    expect(placement?.pathRatio).toBe(0.5);
    expect(placement?.collides).toBe(true);
    expect(overlaps(placement?.bounds as GraphRect, card, 10)).toBe(true);
    expect(placement?.center).toEqual({ x: 160, y: 0 });
  });

  it("moves along a routed vertical edge and ignores distant obstacles", () => {
    const verticalEdge = request("vertical", {
      source: { x: 0, y: 0 },
      target: { x: 0, y: 320 },
      idealCenter: { x: 0, y: 160 },
      pathPoints: [
        { x: 0, y: 0 },
        { x: 0, y: 320 },
      ],
    });
    const localBlocker: GraphRect = { x: -120, y: 100, width: 240, height: 120 };
    const distantBlocker: GraphRect = {
      x: -10_000,
      y: 1_000,
      width: 20_000,
      height: 100,
    };

    const placement = placeGraphEdgeLabels([verticalEdge], [localBlocker, distantBlocker], {
      clearance: 8,
      normalStep: 28,
    }).get("vertical");

    expect(placement?.candidateIndex).toBeGreaterThan(0);
    expect(placement?.collides).toBe(false);
    expect(placement?.center.x).toBe(0);
    expect(overlaps(placement?.bounds as GraphRect, localBlocker, 8)).toBe(false);
    expect(placement?.center.y).toBeLessThan(100);
  });

  it("gives parallel edges separate, collision-free label cards", () => {
    const placements = placeGraphEdgeLabels(
      [request("parallel-b"), request("parallel-a"), request("parallel-c")],
      [],
      { clearance: 8, normalStep: 32 },
    );
    const ordered = ["parallel-a", "parallel-b", "parallel-c"].map((id) => placements.get(id));

    expect(ordered.every((placement) => placement?.collides === false)).toBe(true);
    expect(new Set(ordered.map((placement) => JSON.stringify(placement?.center))).size).toBe(3);
    expect(ordered.every((placement) => placement?.center.y === 0)).toBe(true);
    for (let first = 0; first < ordered.length; first += 1) {
      for (let second = first + 1; second < ordered.length; second += 1) {
        expect(
          overlaps(ordered[first]?.bounds as GraphRect, ordered[second]?.bounds as GraphRect, 8),
        ).toBe(false);
      }
    }
  });

  it("is deterministic regardless of persisted edge order", () => {
    const requests = [
      request("z-edge"),
      request("a-edge"),
      request("m-edge", {
        source: { x: 320, y: 0 },
        target: { x: 0, y: 0 },
      }),
    ];
    const obstacle = { x: 120, y: -20, width: 80, height: 40 };

    const forward = placeGraphEdgeLabels(requests, [obstacle]);
    const reversed = placeGraphEdgeLabels([...requests].reverse(), [obstacle]);

    expect(stablePlacements(reversed)).toEqual(stablePlacements(forward));
  });

  it("prefers visible edge ownership over leaving a densely occupied route", () => {
    const occupiedBand: GraphRect = { x: -1_000, y: -120, width: 2_000, height: 240 };
    const placement = placeGraphEdgeLabels([request("dense-edge")], [occupiedBand], {
      clearance: 8,
      normalStep: 32,
    }).get("dense-edge");

    expect(placement).toBeDefined();
    expect(placement?.collides).toBe(true);
    expect(placement?.center.y).toBe(0);
    expect(overlaps(placement?.bounds as GraphRect, occupiedBand, 8)).toBe(true);
  });

  it("uses only flow coordinates, independent of mobile viewport size and browser zoom", () => {
    const requests = [request("one"), request("two")];
    const obstacles = [{ x: 120, y: -24, width: 80, height: 48 }];
    const desktop = placeGraphEdgeLabels(requests, obstacles);

    Object.defineProperties(window, {
      innerWidth: { configurable: true, value: 390 },
      innerHeight: { configurable: true, value: 844 },
      devicePixelRatio: { configurable: true, value: 2.75 },
    });
    const mobileZoomed = placeGraphEdgeLabels(requests, obstacles);

    expect(stablePlacements(mobileZoomed)).toEqual(stablePlacements(desktop));
  });

  it("keeps a label's larger hit target off a card, not just its visible label (T-234)", () => {
    // A card that ends 22 units above the edge: the visible 24-unit label fits under it at the
    // midpoint, but a 44-unit hit target there would reach into the card's footer.
    const card: GraphRect = { x: 100, y: -122, width: 120, height: 100 };
    const visibleOnly = placeGraphEdgeLabels([request("edge")], [card]).get("edge");
    expect(visibleOnly?.center).toEqual({ x: 160, y: 0 });

    const placed = placeGraphEdgeLabels(
      [request("edge", { hitTarget: { width: 44, height: 44 } })],
      [card],
    ).get("edge");
    if (!placed) throw new Error("label not placed");
    expect(placed.collides).toBe(false);
    expect(placed.bounds).toMatchObject({ width: 96, height: 24 });
    const hit = { x: placed.center.x - 48, y: placed.center.y - 22, width: 96, height: 44 };
    const apart =
      hit.x + hit.width <= card.x - 8 ||
      hit.x >= card.x + card.width + 8 ||
      hit.y >= card.y + card.height + 8 ||
      hit.y + hit.height <= card.y - 8;
    expect(apart, "the hit target keeps its clearance from the card").toBe(true);
  });
});

/** A Smooth-Step route from a card's right side to another card's left side, as the board draws it. */
function smoothStep(source: { x: number; y: number }, target: { x: number; y: number }) {
  const [pathData] = getSmoothStepPath({
    sourceX: source.x,
    sourceY: source.y,
    sourcePosition: Position.Right,
    targetX: target.x,
    targetY: target.y,
    targetPosition: Position.Left,
  });
  return sampleGraphSmoothStepPath(pathData);
}

function routeOf(pathPoints: readonly { x: number; y: number }[]): GraphEdgeRouteShape {
  const shape = graphEdgeRouteShape({ pathPoints });
  if (!shape) throw new Error("the route has no length");
  return shape;
}

/** A straight route through the points, for hand-built cases. */
const line = (...points: [number, number][]) => points.map(([x, y]) => ({ x, y }));

/**
 * One source and eight targets of the same relation, stacked in one column: every route
 * leaves the source on one trunk and turns off it towards its own card. `gap` is the space
 * between the source card and the target cards; cards are 222 x 74 as the board measures them.
 */
function fanOut(gap: number, size = { width: 63.5, height: 24 }) {
  const source = { x: 0, y: 805 };
  const targets = Array.from({ length: 8 }, (_, index) => ({ x: gap, y: index * 230 }));
  const routes = new Map<string, readonly { x: number; y: number }[]>(
    targets.map((target, index) => [`warrior-${index + 1}`, smoothStep(source, target)]),
  );
  const requests = targets.map((target, index) =>
    request(`warrior-${index + 1}`, {
      source,
      target,
      idealCenter: { x: (source.x + target.x) / 2, y: (source.y + target.y) / 2 },
      size,
      hitTarget: { width: 44, height: 44 },
      pathPoints: routes.get(`warrior-${index + 1}`),
    }),
  );
  const cards: GraphRect[] = [
    { x: -222, y: source.y - 37, width: 222, height: 74 },
    ...targets.map((target) => ({ x: target.x, y: target.y - 37, width: 222, height: 74 })),
  ];
  return { source, targets, routes, requests, cards };
}

/** The x of the trunk: where the route runs straight up or down. */
function trunkX(route: readonly { x: number; y: number }[]): number {
  const index = route.findIndex(
    (point, position) => position > 0 && route[position - 1]?.x === point.x,
  );
  const x = route[index]?.x;
  if (x === undefined) throw new Error("the route has no vertical part");
  return x;
}

describe("labels on a shared trunk (T-579)", () => {
  for (const gap of [158, 90, 80]) {
    it(`puts no label of one source's eight edges on the trunk at a card gap of ${gap}`, () => {
      const { targets, routes, requests, cards } = fanOut(gap);
      const placements = placeGraphEdgeLabels(requests, cards);

      expect(placements.size).toBe(8);
      targets.forEach((target, index) => {
        const id = `warrior-${index + 1}`;
        const placement = placements.get(id);
        if (!placement) throw new Error(`${id} was not placed`);
        expect(
          distanceToPolyline(placement.center, routes.get(id) ?? []),
          `${id} leaves its edge`,
        ).toBeLessThan(0.001);
        expect(
          distanceToOtherRoutes(placement.center, routes, id),
          `${id} sits on a part another edge uses`,
        ).toBeGreaterThan(2);
        // The last segment before the target card is the preferred place; with the wide gap
        // the label fits there next to the card.
        if (gap === 158) {
          expect(placement.center.y, `${id} is not on its last segment`).toBeCloseTo(target.y, 6);
        }
      });
    });
  }

  it("keeps a label on its own part where every point of that part collides", () => {
    const { targets, routes, requests } = fanOut(158);
    const id = "warrior-4";
    const route = routes.get(id) ?? [];
    // A card right above the own part, just clear of the line: the 44-unit target of the label
    // reaches into it at every own point. The card does not cover the route, which would hide
    // the part instead of blocking it.
    const lineY = targets[3]?.y ?? 0;
    const blocker: GraphRect = {
      x: trunkX(route) - 20,
      y: lineY - 1_000,
      width: 1_000,
      height: 1_000 - 2,
    };
    const placed = placeGraphEdgeLabels(
      requests.filter((entry) => entry.id === id),
      [blocker],
      {
        otherRoutes: [...routes]
          .filter(([other]) => other !== id)
          .map(([, points]) => routeOf(points)),
      },
    ).get(id);
    if (!placed) throw new Error("label not placed");

    expect(placed.collides).toBe(true);
    expect(distanceToPolyline(placed.center, route)).toBeLessThan(0.001);
    expect(
      distanceToOtherRoutes(placed.center, routes, id),
      "the label went to the trunk",
    ).toBeGreaterThan(2);
    expect(placed.center.y).toBeCloseTo(targets[3]?.y ?? 0, 6);
  });

  it("counts a shared trunk with an edge that carries no label of its own", () => {
    const { targets, routes, requests } = fanOut(158);
    const labelled = requests.slice(0, 1);
    const unlabelled = [...routes].slice(1).map(([, points]) => routeOf(points));
    const placed = placeGraphEdgeLabels(labelled, [], { otherRoutes: unlabelled }).get("warrior-1");
    if (!placed) throw new Error("label not placed");
    expect(distanceToOtherRoutes(placed.center, routes, "warrior-1")).toBeGreaterThan(2);
    expect(placed.center.y).toBeCloseTo(targets[0]?.y ?? 0, 6);

    // Alone, the edge has no trunk to share and keeps its label at the ideal centre.
    const alone = placeGraphEdgeLabels(labelled, []).get("warrior-1");
    expect(alone?.candidateIndex).toBe(0);
  });

  it("falls back to the middle of the longest own part when none is long enough", () => {
    // The fourth warrior leaves the trunk shortly before its card: a label 120 wide does not
    // fit on that own part. Its centre still goes there, and the label reaches over the trunk
    // line instead of sitting on it.
    const { targets, routes } = fanOut(158);
    const id = "warrior-4";
    const route = routes.get(id) ?? [];
    const labelled = fanOut(158, { width: 120, height: 24 }).requests.filter(
      (entry) => entry.id === id,
    );
    const unlabelled = [...routes]
      .filter(([other]) => other !== id)
      .map(([, points]) => routeOf(points));
    const placed = placeGraphEdgeLabels(labelled, [], { otherRoutes: unlabelled }).get(id);
    if (!placed) throw new Error("label not placed");

    expect(placed.collides).toBe(false);
    expect(distanceToPolyline(placed.center, route)).toBeLessThan(0.001);
    expect(
      distanceToOtherRoutes(placed.center, routes, id),
      "the centre lies off the trunk",
    ).toBeGreaterThan(2);
    expect(placed.center.y).toBeCloseTo(targets[3]?.y ?? 0, 6);
    expect(placed.bounds.x, "the label reaches over the trunk line").toBeLessThan(trunkX(route));
  });

  it("places two edges on the very same course as unshared ones", () => {
    const { source, targets, routes } = fanOut(158);
    const course = routes.get("warrior-1");
    const twins = ["twin-a", "twin-b"].map((id) =>
      request(id, {
        pathPoints: course,
        source,
        target: targets[0],
        idealCenter: { x: 79, y: 402 },
      }),
    );
    const placements = placeGraphEdgeLabels(twins, []);
    const [first, second] = ["twin-a", "twin-b"].map((id) => placements.get(id));
    expect(first?.collides).toBe(false);
    expect(second?.collides).toBe(false);
    expect(overlaps(first?.bounds as GraphRect, second?.bounds as GraphRect, 8)).toBe(false);
  });

  // Hand-built straight routes: the labelled edge runs along y = 0 from x = 0.
  const size = { width: 60, height: 24 };
  const along = (pathPoints: readonly { x: number; y: number }[], others: [number, number][][]) =>
    placeGraphEdgeLabels(
      [
        request("edge", {
          source: pathPoints[0],
          target: pathPoints.at(-1),
          idealCenter: { x: 100, y: 0 },
          size,
          pathPoints,
        }),
      ],
      [],
      { otherRoutes: others.map((points) => routeOf(line(...points))) },
    ).get("edge");

  it("does not cut its own part in two where another route only crosses it", () => {
    // Shared from 0 to 100, crossed at 300: one own part from about 100 to 400, middle 250.
    const placed = along(line([0, 0], [400, 0]), [
      [
        [0, 0],
        [100, 0],
        [100, 200],
      ],
      [
        [300, -100],
        [300, 100],
      ],
    ]);
    expect(placed?.center.x).toBeGreaterThan(200);
    expect(placed?.center.x).toBeLessThan(290);
  });

  it("counts a route 1 unit beside it as running along it", () => {
    const placed = along(line([0, 0], [400, 0]), [
      [
        [0, 1],
        [200, 1],
        [200, 200],
      ],
    ]);
    expect(placed?.center.x, "the label stayed on the shared part").toBeGreaterThan(200);
  });

  it("prefers the last own part before the target to an earlier one", () => {
    // Shared from 200 to 300; both own parts are long enough for the label.
    const placed = along(line([0, 0], [600, 0]), [
      [
        [200, 100],
        [200, 0],
        [300, 0],
        [300, 100],
      ],
    ]);
    expect(placed?.center.x).toBeGreaterThan(300);
  });

  it("takes the later of two equally long own parts when neither is long enough", () => {
    // Shared from 100 to 200: two own parts of 96, the label is 120 wide.
    const placed = placeGraphEdgeLabels(
      [
        request("edge", {
          target: { x: 300, y: 0 },
          idealCenter: { x: 50, y: 0 },
          size: { width: 120, height: 24 },
          pathPoints: line([0, 0], [300, 0]),
        }),
      ],
      [],
      {
        otherRoutes: [routeOf(line([100, 100], [100, 0], [200, 0], [200, 100]))],
      },
    ).get("edge");
    expect(placed?.center.x).toBeGreaterThan(200);
  });

  it("prefers a place where the whole label is own to one where only its centre is", () => {
    // Shared from 200 to 300. A card just above the last own part blocks it except its first
    // few units, where the label would reach back over the shared part; the earlier own part
    // is free. The card stays clear of the line: a card over it would hide the part instead.
    const placed = placeGraphEdgeLabels(
      [
        request("edge", {
          target: { x: 600, y: 0 },
          size,
          pathPoints: line([0, 0], [600, 0]),
        }),
      ],
      [{ x: 347, y: -50, width: 400, height: 48 }],
      { otherRoutes: [routeOf(line([200, 100], [200, 0], [300, 0], [300, 100]))] },
    ).get("edge");
    if (!placed) throw new Error("label not placed");
    expect(placed.collides).toBe(false);
    expect(placed.bounds.x + placed.bounds.width, "the label reaches the shared part").toBeLessThan(
      200,
    );
  });

  it("looks only at the routes near each one on a board of 600 near and 50 far-reaching edges", () => {
    // 400 cards on a grid, 600 edges between near cards, every second source with three
    // edges; the quadratic pass looked at 600 x 599 route pairs.
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const card = (index: number) => ({ x: (index % 20) * 380, y: Math.floor(index / 20) * 230 });
    const requests = Array.from({ length: 600 }, (_, index) => {
      const from = card(Math.floor(index / 3) * 2);
      const to = {
        x: from.x + (1 + Math.floor(random() * 3)) * 380,
        y: from.y + (Math.floor(random() * 5) - 2) * 230,
      };
      const source = { x: from.x + 222, y: from.y + 37 };
      const target = { x: to.x, y: to.y + 37 };
      return request(`edge-${index}`, {
        source,
        target,
        idealCenter: { x: (source.x + target.x) / 2, y: (source.y + target.y) / 2 },
        pathPoints: smoothStep(source, target),
      });
    });
    // 50 edges that reach around the whole board, 10 units apart: their boxes cover every
    // card, their pieces run outside the grid. A route is near another only where its pieces
    // are, not wherever its box reaches.
    const around = Array.from({ length: 50 }, (_, index) => {
      const offset = index * 10;
      const pathPoints = line(
        [-500 - offset, 5_000],
        [-500 - offset, -500 - offset],
        [8_000 + offset, -500 - offset],
        [8_000 + offset, 5_000],
      );
      const source = pathPoints[0] ?? { x: 0, y: 0 };
      const target = pathPoints.at(-1) ?? source;
      return request(`around-${index}`, {
        source,
        target,
        idealCenter: { x: 3_750, y: -500 - offset },
        pathPoints,
      });
    });
    const metrics = { routePairs: 0, routes: 0, parses: 0 };
    const placements = placeGraphEdgeLabels([...requests, ...around], [], { metrics });

    expect(placements.size).toBe(650);
    expect(metrics.routePairs).toBeGreaterThan(0);
    expect(metrics.routePairs).toBeLessThan((600 * 599) / 10);
  });
});

describe("zoom-independent hit targets", () => {
  const card: GraphRect = { x: 0, y: 0, width: 240, height: 100 };
  const target = 44;
  const reserved = { width: target, height: target };
  const labelSize = { width: 60, height: 24 };
  const minZoom = graphEdgeLabelMinZoom(target);

  function overlap(first: GraphRect, second: GraphRect): number {
    const width =
      Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x);
    const height =
      Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y);
    return width > 0 && height > 0 ? width * height : 0;
  }

  // Edges run past the card at every distance from touching to well clear, below and beside it,
  // so some of them place their label right at the edge of the reserved room.
  function requests(): GraphEdgeLabelRequest[] {
    const result: GraphEdgeLabelRequest[] = [];
    for (let gap = 0; gap <= 60; gap += 2) {
      const below = card.y + card.height + gap;
      const right = card.x + card.width + gap;
      result.push(
        {
          id: `below-${gap}`,
          source: { x: -80, y: below },
          target: { x: 320, y: below },
          idealCenter: { x: 120, y: below },
          size: labelSize,
          hitTarget: reserved,
        },
        {
          id: `right-${gap}`,
          source: { x: right, y: -80 },
          target: { x: right, y: 180 },
          idealCenter: { x: right, y: 50 },
          size: labelSize,
          hitTarget: reserved,
        },
      );
    }
    return result;
  }

  /** How far the full-size target of every placed label reaches into the card at a zoom. */
  function targetOverlaps(zoom: number): Map<string, number> {
    const overlaps = new Map<string, number>();
    for (const request of requests()) {
      const placement = placeGraphEdgeLabels([request], [card]).get(request.id);
      if (!placement || placement.collides) continue;
      // The zoom only enters at render time: the same placement is drawn at every zoom.
      const width = Math.max(target / zoom, labelSize.width);
      const height = Math.max(target / zoom, labelSize.height);
      const box = {
        x: placement.center.x - width / 2,
        y: placement.center.y - height / 2,
        width,
        height,
      };
      overlaps.set(request.id, overlap(box, card));
      expect(overlap(placement.bounds, card), `visible label ${request.id}`).toBe(0);
    }
    expect(overlaps.size).toBeGreaterThan(20);
    return overlaps;
  }

  it.each([minZoom, 0.8, 1])("keeps the full-size target off the card at zoom %s", (zoom) => {
    for (const [id, area] of targetOverlaps(zoom)) expect(area, id).toBeCloseTo(0, 6);
  });

  // Why the label gives up its pointer target below the threshold.
  it.each([0.4, 0.55, minZoom - 0.01])(
    "has no room for the full-size target at zoom %s, where it would reach into the card",
    (zoom) => {
      expect(Math.max(...targetOverlaps(zoom).values())).toBeGreaterThan(0);
    },
  );

  it("derives the threshold from the target and the clearance placement keeps", () => {
    expect(minZoom).toBeCloseTo(44 / 60, 10);
    expect(graphEdgeLabelMinZoom(44, 0)).toBe(1);
  });
});
