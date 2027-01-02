import type { ComponentType } from "react";
import { createCloudSlot } from "./cloud/cloudSlot";
import { ALL_PROVIDERS, offeredProviders } from "./cloud/profiles";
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

// An engine without a slot is not offered: an own key only for the providers that were tried with
// a real one, or all of them with QUILTOR_TEST_HOOKS=1 (T-264). Constants, so a render gets the
// same object each time.
const NO_SLOTS: ClientEngineSlots = {};
const TEST_HOOK_SLOTS: ClientEngineSlots = { cloud: createCloudSlot(ALL_PROVIDERS) };
const CLIENT_AI_SLOTS: ClientEngineSlots = {
  webllm: WEBLLM_SLOT,
  ...(offeredProviders.length ? { cloud: createCloudSlot(offeredProviders) } : {}),
};
const ALL_SLOTS: ClientEngineSlots = { webllm: WEBLLM_SLOT, ...TEST_HOOK_SLOTS };

/** The browser engines this server lets the client offer (capabilities `instance`). */
export function clientEngineSlots(
  instance: { testHooks?: boolean; clientAi?: boolean } | null,
): ClientEngineSlots {
  const clientAi = instance?.clientAi === true;
  if (instance?.testHooks === true) return clientAi ? ALL_SLOTS : TEST_HOOK_SLOTS;
  return clientAi ? CLIENT_AI_SLOTS : NO_SLOTS;
}
