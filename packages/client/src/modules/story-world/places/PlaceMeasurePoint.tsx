import { centredAnchor, PlaceAnchors } from "./PlaceAnchors";
import "./PlaceMeasurePoint.css";

/**
 * A free point the author set while measuring.
 *
 * Only a marker and an anchor for the measuring line: it is not a place, is never
 * stored, and nothing can pick it up. The node is centred on that point, so its
 * middle is exactly where a distance is taken from.
 */
export function PlaceMeasurePoint() {
  return (
    <div className="place-measure-point" aria-hidden="true">
      <span className="place-measure-point__dot" />
      <PlaceAnchors style={centredAnchor} />
    </div>
  );
}
