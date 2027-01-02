import { type ProviderProfileId, quiltorClient } from "../../../../platform";
import type { ClientEngineSlot } from "../registry";
import { createCloudPanel } from "./CloudPanel";
import { createCloudExecutor } from "./cloudExecutor";
import { createCloudStore } from "./cloudStore";
import { CLOUD_PROFILES } from "./profiles";

/** The engine behind an author's own key, for the providers on offer (T-264). */
export function createCloudSlot(offered: readonly ProviderProfileId[]): ClientEngineSlot {
  // Both looked up per call, so the slot never holds a gateway from before the client was set up.
  const store = createCloudStore(offered, () => quiltorClient.platform);
  const executor = createCloudExecutor(store, {
    callProvider: (profile, call) =>
      quiltorClient.application.assistant.callProvider(profile, call),
  });
  return {
    executor,
    wire() {
      const { provider } = store.getState();
      return {
        kind: "cloud",
        provider,
        grammar: CLOUD_PROFILES[provider].grammar,
        model: store.access(provider).model,
      };
    },
    Panel: createCloudPanel(store),
    unready: { subscribe: store.subscribe, get: () => store.getState().key === null },
  };
}
