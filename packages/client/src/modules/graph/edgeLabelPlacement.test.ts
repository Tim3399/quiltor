import { getSmoothStepPath, Position } from "@xyflow/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  type GraphEdgeLabelRequest,
  type GraphRect,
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

function distanceToPolyline(
  point: { x: number; y: number },
  path: readonly { x: number; y: number }[],
) {
  return path.slice(1).reduce((closest, end, index) => {
    const start = path[index];
    const delta = { x: end.x - start.x, y: end.y - start.y };
    const squaredLength = delta.x * delta.x + delta.y * delta.y;
    const ratio =
      squaredLength > 0
        ? Math.min(
            1,
            Math.max(
              0,
              ((point.x - start.x) * delta.x + (point.y - start.y) * delta.y) / squaredLength,
            ),
          )
        : 0;
    const projection = { x: start.x + delta.x * ratio, y: start.y + delta.y * ratio };
    return Math.min(closest, Math.hypot(point.x - projection.x, point.y - projection.y));
  }, Number.POSITIVE_INFINITY);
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

/** The smallest distance from the point to any of the other routes. */
function distanceToOthers(
  point: { x: number; y: number },
  routes: ReadonlyMap<string, readonly { x: number; y: number }[]>,
  own: string,
) {
  return Math.min(
    ...[...routes].filter(([id]) => id !== own).map(([, path]) => distanceToPolyline(point, path)),
  );
}

describe("labels on a shared trunk (T-579)", () => {
  // One source and eight targets of the same relation, stacked in one column: every route
  // leaves the source on one trunk and turns off it towards its own card.
  const source = { x: 0, y: 805 };
  const targets = Array.from({ length: 8 }, (_, index) => ({ x: 158, y: index * 230 }));
  const routes = new Map<string, readonly { x: number; y: number }[]>(
    targets.map((target, index) => [`warrior-${index + 1}`, smoothStep(source, target)]),
  );
  const fanOut = (size = { width: 63.5, height: 24 }) =>
    targets.map((target, index) =>
      request(`warrior-${index + 1}`, {
        source,
        target,
        idealCenter: { x: (source.x + target.x) / 2, y: (source.y + target.y) / 2 },
        size,
        hitTarget: { width: 44, height: 44 },
        pathPoints: routes.get(`warrior-${index + 1}`),
      }),
    );

  it("puts each label of one source's eight edges on a part no other edge uses", () => {
    const cards: GraphRect[] = [
      { x: -222, y: source.y - 37, width: 222, height: 74 },
      ...targets.map((target) => ({ x: target.x, y: target.y - 37, width: 222, height: 74 })),
    ];
    const placements = placeGraphEdgeLabels(fanOut(), cards);

    expect(placements.size).toBe(8);
    targets.forEach((target, index) => {
      const id = `warrior-${index + 1}`;
      const placement = placements.get(id);
      if (!placement) throw new Error(`${id} was not placed`);
      const route = routes.get(id) ?? [];
      expect(placement.collides, `${id} collides`).toBe(false);
      expect(distanceToPolyline(placement.center, route), `${id} leaves its edge`).toBeLessThan(
        0.001,
      );
      expect(
        distanceToOthers(placement.center, routes, id),
        `${id} sits on a part another edge uses`,
      ).toBeGreaterThan(2);
      // The last segment before the target card is the preferred place.
      expect(placement.center.y, `${id} is not on its last segment`).toBeCloseTo(target.y, 6);
    });
  });

  it("counts a shared trunk with an edge that carries no label of its own", () => {
    const labelled = fanOut().slice(0, 1);
    const unlabelled = [...routes].slice(1).map(([, pathPoints]) => ({ pathPoints }));
    const placed = placeGraphEdgeLabels(labelled, [], { otherRoutes: unlabelled }).get("warrior-1");
    if (!placed) throw new Error("label not placed");
    expect(distanceToOthers(placed.center, routes, "warrior-1")).toBeGreaterThan(2);
    expect(placed.center.y).toBeCloseTo(targets[0]?.y ?? 0, 6);

    // Alone, the edge has no trunk to share and keeps its label at the ideal centre.
    const alone = placeGraphEdgeLabels(labelled, []).get("warrior-1");
    expect(alone?.candidateIndex).toBe(0);
  });

  it("falls back to the middle of the longest own part when none is long enough", () => {
    // The fourth warrior leaves the trunk 79 units before its card: a label 120 wide does
    // not fit on that own part. Its centre still goes there, and the label reaches over the
    // trunk line instead of sitting on it.
    const id = "warrior-4";
    const labelled = fanOut({ width: 120, height: 24 }).filter((entry) => entry.id === id);
    const unlabelled = [...routes]
      .filter(([other]) => other !== id)
      .map(([, pathPoints]) => ({ pathPoints }));
    const placed = placeGraphEdgeLabels(labelled, [], { otherRoutes: unlabelled }).get(id);
    if (!placed) throw new Error("label not placed");

    expect(placed.collides).toBe(false);
    expect(distanceToPolyline(placed.center, routes.get(id) ?? [])).toBeLessThan(0.001);
    expect(distanceToOthers(placed.center, routes, id), "centre on the trunk").toBeGreaterThan(2);
    expect(placed.center.y).toBeCloseTo(targets[3]?.y ?? 0, 6);
    expect(placed.bounds.x, "the label is wider than its own part").toBeLessThan(79);
  });

  it("places two edges on the very same course as unshared ones", () => {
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
});
