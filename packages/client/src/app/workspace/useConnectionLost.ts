import { useState } from "react";
import { NetworkFailure } from "../../platform";
import type { SavePhase } from "../../shared";

type SaveState = { phase: SavePhase; failure: unknown };

/** Nothing is waiting to be saved. */
export function allSaved(saves: readonly SaveState[]): boolean {
  return saves.every(({ phase }) => phase === "saved" || phase === "idle");
}

/**
 * Whether saving failed for want of a connection and has not recovered since. Typing on and
 * every retry in between reset the failure of the save itself; the answer stays, so the notice
 * it carries does not come and go with each attempt. It ends with a save that works, or with
 * a failure that has another cause.
 */
export function useConnectionLost(saves: readonly SaveState[]): boolean {
  const [lost, setLost] = useState(false);
  const next =
    saves.some(({ failure }) => failure instanceof NetworkFailure) ||
    (lost && !allSaved(saves) && !saves.some(({ failure }) => failure));
  if (next !== lost) setLost(next);
  return next;
}
