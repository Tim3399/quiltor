import { useCallback, useState } from "react";
import { quiltorClient } from "../../../platform";
import type { FigureKind, FigureNode } from "../model";
import { FIGURE_KINDS } from "./figureTypes";

/**
 * Which element types the figure board leaves out (T-664). A choice of this device and this
 * world, kept in the platform preferences like the folded groups of the overview: it never
 * touches the document, so saving, export, sync and undo do not see it.
 */
export type HiddenKinds = ReadonlySet<FigureKind>;

export const NO_HIDDEN_KINDS: HiddenKinds = new Set();

const storageKeyFor = (worldId: string | undefined) =>
  `quiltor:figure-hidden-kinds:${worldId ?? ""}`;

/** A node without a kind is a figure, as everywhere else on the board. */
export const kindOf = (node: Pick<FigureNode, "type">): FigureKind => node.type ?? "person";

export function isShownKind(node: Pick<FigureNode, "type">, hidden: HiddenKinds): boolean {
  return !hidden.has(kindOf(node));
}

function readHidden(storageKey: string): HiddenKinds {
  try {
    const parsed: unknown = JSON.parse(quiltorClient.platform.preferences.get(storageKey) ?? "[]");
    if (!Array.isArray(parsed)) return NO_HIDDEN_KINDS;
    // Only known kinds: a value written by a newer version must not hide nothing by accident.
    const kinds = FIGURE_KINDS.filter((kind) => (parsed as unknown[]).includes(kind));
    return kinds.length ? new Set(kinds) : NO_HIDDEN_KINDS;
  } catch {
    return NO_HIDDEN_KINDS;
  }
}

export type TypeFilter = {
  hidden: HiddenKinds;
  setKindHidden: (kind: FigureKind, hidden: boolean) => void;
  showAll: () => void;
};

/**
 * The stored value is read while rendering and again when the world changes, never in an
 * effect, so a hidden type does not flash on the board first.
 */
export function useFigureTypeFilter(worldId: string | undefined): TypeFilter {
  const storageKey = storageKeyFor(worldId);
  const [state, setState] = useState(() => ({ key: storageKey, hidden: readHidden(storageKey) }));
  let hidden = state.hidden;
  if (state.key !== storageKey) {
    hidden = readHidden(storageKey);
    setState({ key: storageKey, hidden });
  }
  const write = useCallback(
    (next: HiddenKinds) => {
      if (next.size) {
        quiltorClient.platform.preferences.set(storageKey, JSON.stringify([...next]));
      } else {
        quiltorClient.platform.preferences.remove(storageKey);
      }
      setState({ key: storageKey, hidden: next });
    },
    [storageKey],
  );
  const setKindHidden = useCallback(
    (kind: FigureKind, hide: boolean) => {
      if (hidden.has(kind) === hide) return;
      const next = new Set(hidden);
      if (hide) next.add(kind);
      else next.delete(kind);
      write(next);
    },
    [hidden, write],
  );
  const showAll = useCallback(() => {
    if (hidden.size) write(NO_HIDDEN_KINDS);
  }, [hidden, write]);
  return { hidden, setKindHidden, showAll };
}
