/** Geometry checks the label-placement tests share. */

type Point = { x: number; y: number };

/** The shortest distance from the point to the polyline. */
export function distanceToPolyline(point: Point, path: readonly Point[]): number {
  return path.slice(1).reduce((closest, end, index) => {
    const start = path[index];
    if (!start) return closest;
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
    const projected = { x: start.x + delta.x * ratio, y: start.y + delta.y * ratio };
    return Math.min(closest, Math.hypot(point.x - projected.x, point.y - projected.y));
  }, Number.POSITIVE_INFINITY);
}

/** The shortest distance from the point to any of the routes except the one named `own`. */
export function distanceToOtherRoutes(
  point: Point,
  routes: ReadonlyMap<string, readonly Point[]>,
  own: string,
): number {
  let closest = Number.POSITIVE_INFINITY;
  for (const [id, route] of routes) {
    if (id !== own) closest = Math.min(closest, distanceToPolyline(point, route));
  }
  return closest;
}
