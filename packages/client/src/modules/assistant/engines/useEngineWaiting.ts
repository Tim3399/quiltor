import { useCallback, useSyncExternalStore } from "react";
import { useInstanceCapabilities } from "../../../shared/capabilities";
import { type ClientEngineSlot, clientEngineSlots } from "./registry";

/**
 * Whether a job of this page waits for the GPU (T-433). Only a browser engine working a ticket
 * ever says so, and it stops with its job; a job on the server has no part in it. Asked of every
 * engine on offer, not the chosen one: the choice may change while the job runs.
 */
export function useEngineWaiting(): boolean {
  const slots = clientEngineSlots(useInstanceCapabilities());
  const waiting = slots.webllm?.waiting;
  const subscribe = useCallback(
    (listener: () => void) => waiting?.subscribe(listener) ?? (() => {}),
    [waiting],
  );
  return useSyncExternalStore(subscribe, () => waiting?.get() ?? false);
}

/** Whether the chosen engine has no model to answer with (T-288). */
export function useEngineUnready(slot: ClientEngineSlot | null): boolean {
  const unready = slot?.unready;
  const subscribe = useCallback(
    (listener: () => void) => unready?.subscribe(listener) ?? (() => {}),
    [unready],
  );
  return useSyncExternalStore(subscribe, () => unready?.get() ?? false);
}

/** Whether the engine is fetching its model right now: there is nothing for her to do. */
export function useEngineDownloading(slot: ClientEngineSlot | null): boolean {
  const downloading = slot?.downloading;
  const subscribe = useCallback(
    (listener: () => void) => downloading?.subscribe(listener) ?? (() => {}),
    [downloading],
  );
  return useSyncExternalStore(subscribe, () => downloading?.get() ?? false);
}

/** Whether the engine's model is being removed right now (F-676s5-3). */
export function useEngineRemoving(slot: ClientEngineSlot | null): boolean {
  const removing = slot?.removing;
  const subscribe = useCallback(
    (listener: () => void) => removing?.subscribe(listener) ?? (() => {}),
    [removing],
  );
  return useSyncExternalStore(subscribe, () => removing?.get() ?? false);
}
