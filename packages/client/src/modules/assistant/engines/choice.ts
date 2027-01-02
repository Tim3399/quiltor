import type { ClientEngineSlots } from "./registry";
import type { AssistantEngineKind } from "./types";

// Not a secret: which engine the user picked. A provider key never goes here (T-264).
const ENGINE_PREFERENCE_KEY = "quiltor-assistant-engine";

type Preferences = {
  get(key: string): string | null;
  set(key: string, value: string): void;
};

const KINDS: readonly AssistantEngineKind[] = ["server", "webllm", "cloud"];

export type EngineOffer = {
  /** May this session use the server's model (capabilities `user.serverAi`). */
  serverAi: boolean;
  /** May jobs run on a browser engine here (capabilities `instance.clientAi`). */
  clientAi: boolean;
  /** Does this browser have WebGPU, which the in-browser engine needs. */
  webgpu: boolean;
  /**
   * Does the server's model run on the author's own computer (capabilities
   * `instance.assistantInstall`: she installs it herself). Then it is the only engine.
   */
  ownComputer: boolean;
  slots: ClientEngineSlots;
};

/**
 * The engines this user can pick right now, in display order (D-205, T-275 Nachtrag 3).
 *
 * On a computer of one's own the model already runs there: it is the only engine, and a
 * browser engine would add nothing. On a hosted server the browser engine is always offered,
 * so a text need not go to the server; the server AI joins it with the premium role.
 */
export function availableEngines(offer: EngineOffer): AssistantEngineKind[] {
  if (offer.ownComputer) return ["server"];
  const engines: AssistantEngineKind[] = offer.serverAi ? ["server"] : [];
  if (offer.clientAi && offer.webgpu && offer.slots.webllm) engines.push("webllm");
  if (offer.clientAi && offer.slots.cloud) engines.push("cloud");
  return engines;
}

function readEngineChoice(preferences: Preferences): AssistantEngineKind | null {
  const stored = preferences.get(ENGINE_PREFERENCE_KEY);
  return KINDS.find((kind) => kind === stored) ?? null;
}

function writeEngineChoice(preferences: Preferences, kind: AssistantEngineKind): void {
  preferences.set(ENGINE_PREFERENCE_KEY, kind);
}

/**
 * The choice this page shows, one for every caller on it, and the one it sends with: another
 * tab may change the stored one, and a text must not go to an engine this page does not name
 * (F-264s3-1). It follows the other tab through the `storage` event; a missed event leaves the
 * shown choice in force.
 */
export function createPageChoice(preferences: () => Preferences) {
  const listeners = new Set<() => void>();
  let shown: AssistantEngineKind | null = null;
  const show = (kind: AssistantEngineKind | null) => {
    shown = kind;
    for (const listener of listeners) listener();
  };
  const follow = (event: StorageEvent) => {
    // No key: the whole storage was cleared.
    if (event.key === null || event.key === ENGINE_PREFERENCE_KEY) {
      show(readEngineChoice(preferences()));
    }
  };
  return {
    /** Nobody shows a choice while nobody listens: then it is the stored one. */
    get: () => (listeners.size ? shown : readEngineChoice(preferences())),
    subscribe(listener: () => void) {
      if (!listeners.size) {
        shown = readEngineChoice(preferences());
        globalThis.addEventListener("storage", follow);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) globalThis.removeEventListener("storage", follow);
      };
    },
    choose(kind: AssistantEngineKind) {
      writeEngineChoice(preferences(), kind);
      show(kind);
    },
  };
}

/**
 * The stored choice while it is still on offer, else the first engine offered, else the server.
 * An own key is never that first one: it sends her text to a company and she pays for it, so it
 * runs only once she chose it (T-264-F1). The engine may then be one that is not on offer.
 * `kept` is a stored choice that stays even when it is not on offer: the author chose the
 * browser engine so that no text goes to the server, and a missing WebGPU must not move her
 * there behind her back (D-205, T-275 F4).
 */
export function effectiveEngine(
  stored: AssistantEngineKind | null,
  available: readonly AssistantEngineKind[],
  kept: AssistantEngineKind | null = null,
): AssistantEngineKind {
  if (stored && (stored === kept || available.includes(stored))) return stored;
  return available.find((kind) => kind !== "cloud") ?? "server";
}
