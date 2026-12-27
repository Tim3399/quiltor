import type { ComponentType } from "react";
import { TEST_PROFILE_SLOT } from "./cloud/testProfile";
import type { AssistantEngineWire, ClientEngineExecutor, ClientEngineKind } from "./types";
import { WEBLLM_SLOT } from "./webllm/webllmSlot";

/**
 * One browser engine as the assistant drawer offers it: the executor that answers relay
 * tickets, what a job names as its engine, and the panel shown in the status view while the
 * engine is chosen (key entry, model download, ...).
 */
export type ClientEngineSlot = {
  executor: ClientEngineExecutor;
  /** For a job an earlier page left open, where that differs: nobody asked this page for it. */
  resumeExecutor?: ClientEngineExecutor;
  wire(): AssistantEngineWire;
  Panel?: ComponentType;
  /** Whether a job on this engine waits for the GPU right now, as a store to subscribe to. */
  waiting?: { subscribe(listener: () => void): () => void; get(): boolean };
  /** Whether the engine has nothing to answer with until the author does something (T-288). */
  unready?: { subscribe(listener: () => void): () => void; get(): boolean };
  /** True while the model is being fetched. */
  downloading?: { subscribe(listener: () => void): () => void; get(): boolean };
  /** True while the author's removal of the model runs; the engine's panel says so. */
  removing?: { subscribe(listener: () => void): () => void; get(): boolean };
};

export type ClientEngineSlots = Partial<Record<ClientEngineKind, ClientEngineSlot>>;

// Filled one engine at a time: the cloud executor's test profile in T-61 part 8a, WebLLM in
// part 7, the real cloud profiles in T-264. An engine without a slot is not offered, so a user
// sees no cloud option before T-264. Constants, so a render gets the same object each time.
const NO_SLOTS: ClientEngineSlots = {};
const TEST_HOOK_SLOTS: ClientEngineSlots = { cloud: TEST_PROFILE_SLOT };
const WEBLLM_SLOTS: ClientEngineSlots = { webllm: WEBLLM_SLOT };
const ALL_SLOTS: ClientEngineSlots = { webllm: WEBLLM_SLOT, cloud: TEST_PROFILE_SLOT };

/** The browser engines this server lets the client offer (capabilities `instance`). */
export function clientEngineSlots(
  instance: { testHooks?: boolean; clientAi?: boolean } | null,
): ClientEngineSlots {
  const webllm = instance?.clientAi === true;
  if (instance?.testHooks === true) return webllm ? ALL_SLOTS : TEST_HOOK_SLOTS;
  return webllm ? WEBLLM_SLOTS : NO_SLOTS;
}
