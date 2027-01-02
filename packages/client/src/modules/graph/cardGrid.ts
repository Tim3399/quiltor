/** The raster the cards of a story board stand on. */
export const GRID_SIZE = 48;

type GridCard = { x: number; y: number; width?: number; height?: number; pinned?: boolean };
type Spot = Omit<GridCard, "pinned">;

/** A card without a size of its own is 200x96 (see .story-node); a favourite is larger. */
const CARD = { width: 200, height: 96 };
/** Between two cards there is at least this much room, so that a line gets past them. */
const GUTTER = 40;

/** From where the next card may stand: a grid step, so a nudged card still sits on the grid. */
const clearance = (size: number) => Math.ceil((size + GUTTER) / GRID_SIZE) * GRID_SIZE;

/** Snap to the grid. The `|| 0` folds the negative zero that -24 would otherwise produce. */
function snap(value: number) {
  return Math.round(value / GRID_SIZE) * GRID_SIZE || 0;
}

/** Whether two cards stand so close that no line gets past between them. */
export function tooClose(a: Spot, b: Spot) {
  const [left, right] = a.x < b.x ? [a, b] : [b, a];
  const [upper, lower] = a.y < b.y ? [a, b] : [b, a];
  return (
    right.x - left.x < clearance(left.width ?? CARD.width) &&
    lower.y - upper.y < clearance(upper.height ?? CARD.height)
  );
}

/** Grid offsets ordered by how far they move a card, nearest first. */
function* nearbyCells(): Generator<{ x: number; y: number }> {
  yield { x: 0, y: 0 };
  for (let ring = 1; ring <= 40; ring += 1) {
    for (let column = -ring; column <= ring; column += 1) {
      for (let row = -ring; row <= ring; row += 1) {
        if (Math.max(Math.abs(column), Math.abs(row)) !== ring) continue;
        yield { x: column * GRID_SIZE, y: row * GRID_SIZE };
      }
    }
  }
}

/**
 * Tidy the surface: snap every element to the grid, then move apart the ones that would
 * still sit on top of each other.
 *
 * Rounding alone was not enough -- it could even push two overlapping cards onto exactly the
 * same coordinates. Elements are visited top-to-bottom and left-to-right, and one that has
 * room where it already stands does not move at all, so the arrangement the author built
 * survives and the result is the same on every run.
 *
 * A pinned card keeps its place, on the grid or off it, and the others give way to it.
 */
export function alignNodesToGrid<Card extends GridCard>(nodes: readonly Card[]): Card[] {
  const order = nodes
    .map((node, index) => ({ node, index }))
    .filter(({ node }) => !node.pinned)
    .sort(
      (left, right) =>
        left.node.y - right.node.y || left.node.x - right.node.x || left.index - right.index,
    );
  const placed: Spot[] = nodes.filter((node) => node.pinned);
  const positions = new Map<number, { x: number; y: number }>();

  for (const { node, index } of order) {
    const snapped = { x: snap(node.x), y: snap(node.y) };
    let spot = snapped;
    const { width, height } = node;
    for (const offset of nearbyCells()) {
      spot = { x: snapped.x + offset.x, y: snapped.y + offset.y };
      if (!placed.some((other) => tooClose({ ...spot, width, height }, other))) break;
    }
    placed.push({ ...spot, width, height });
    positions.set(index, spot);
  }

  return nodes.map((node, index) => ({ ...node, ...positions.get(index) }));
}
