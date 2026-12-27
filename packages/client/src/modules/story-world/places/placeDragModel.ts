import type { FigureState } from "../model";
import { isPlaceDisplayPin } from "./placeCanvasModel";
import { isExpandedMap, type LevelRect, placementForDrop } from "./placeLevels";

export interface DragClientPoint {
  x: number;
  y: number;
}

/** The pointer that ended or currently drives a React Flow mouse/touch drag. */
export function dragClientPoint(event: MouseEvent | TouchEvent): DragClientPoint | undefined {
  if ("touches" in event) {
    const touch = event.touches[0] ?? event.changedTouches[0];
    return touch ? { x: touch.clientX, y: touch.clientY } : undefined;
  }
  return Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
    ? { x: event.clientX, y: event.clientY }
    : undefined;
}

/** A card rectangle whose semantic anchor is exactly the pointer, independent of grab offset. */
export function cardPositionAtPointer(
  pointer: DragClientPoint,
  size?: { width?: number; height?: number },
): DragClientPoint {
  return {
    x: pointer.x - (size?.width ?? 0) / 2,
    y: pointer.y - (size?.height ?? 0) / 2,
  };
}

export function placeDropFrame({
  pointer,
  position,
  size,
  anchored,
  pin,
}: {
  pointer?: DragClientPoint;
  position: DragClientPoint;
  size?: { width?: number; height?: number };
  anchored: boolean;
  pin: boolean;
}): { position: DragClientPoint; size?: { width?: number; height?: number } } {
  if (pin) return { position: pointer ?? position };
  if (pointer) return { position: cardPositionAtPointer(pointer, size), size };
  return {
    position: anchored
      ? {
          x: position.x - (size?.width ?? 0) / 2,
          y: position.y - (size?.height ?? 0) / 2,
        }
      : position,
    size,
  };
}

/** A node of the canvas where a drag, or a key, has left it. */
export interface DroppedNode {
  id: string;
  position: DragClientPoint;
  measured?: { width?: number; height?: number };
}

/**
 * Where a drag came to rest decides what the place now belongs to.
 *
 * Dropped on a laid-out map, it becomes something standing on that map and is
 * remembered as a fraction of it -- which is what carries it along when the
 * map is later moved or resized. Dropped anywhere else, it goes back to being
 * a place on the level itself, positioned outright.
 *
 * The state itself comes back where nothing has changed.
 */
export function placesAfterDrop(
  state: FigureState,
  { id, position, measured }: DroppedNode,
  {
    pointer,
    levelId,
    levelGround,
    openMapIds,
    grid,
  }: {
    pointer?: DragClientPoint;
    levelId: string | undefined;
    levelGround: LevelRect | undefined;
    /** The maps laid out on the open level. */
    openMapIds: ReadonlySet<string>;
    /** The ruling a map is held to; 0 for none. */
    grid: number;
  },
): FigureState {
  if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) return state;
  const dragged = state.nodes.find((item) => item.id === id);
  if (!dragged) return state;
  // As they stand in `state`: a map dragged along is already in its new place.
  const maps = state.nodes.filter((item) => openMapIds.has(item.id));

  // An anchored place is drawn around its centre, so React Flow reports the centre too.
  // Everything else here works from the top-left corner -- a place only now being
  // dragged onto a map still comes from the level and reports the corner, and an opened-out
  // map is drawn from its corner wherever it lies.
  const isMap = isExpandedMap(dragged);
  const drop = placeDropFrame({
    pointer: isMap ? undefined : pointer,
    position,
    size: measured,
    anchored:
      !isMap && (Boolean(levelGround) || maps.some((map) => map.id === dragged.parentPlaceId)),
    pin: isPlaceDisplayPin(dragged),
  });
  const patch = placementForDrop({
    dragged,
    nodes: state.nodes,
    maps,
    levelId,
    levelGround,
    position: drop.position,
    size: drop.size,
    grid,
  });

  const next = { ...dragged, ...patch };
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  if (keys.every((key) => next[key] === dragged[key])) return state;
  return { ...state, nodes: state.nodes.map((item) => (item.id === id ? next : item)) };
}
