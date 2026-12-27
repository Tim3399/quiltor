import { quiltorClient } from "../../../../platform";
import { newRandomId } from "../../../../shared/pageLocks";
import type { ClientEngineSlot } from "../registry";
import { createModelStore, lacksModel } from "./modelStore";
import { createResumeExecutor } from "./resumeExecutor";
import { createRunGuard, guardedRuntime } from "./runGuard";
import { createWebllmPanel } from "./WebllmPanel";
import { createWebllmExecutor } from "./webllmExecutor";
import { createWebllmRuntime, MODEL_ID } from "./webllmRuntime";
import type { WebllmPackage, WebllmRuntime } from "./webllmTypes";

// The package is loaded on first use: it is large, and most users never pick this engine.
let runtime: Promise<WebllmRuntime> | null = null;
function loaded(): Promise<WebllmRuntime> {
  runtime ??= import("@mlc-ai/web-llm").then((webllm) =>
    createWebllmRuntime(
      webllm as unknown as WebllmPackage,
      () => new Worker(new URL("./browserAi.worker.ts", import.meta.url), { type: "module" }),
    ),
  );
  // One that failed is not kept, or no later try could end otherwise (F-N23s9-2).
  const own = runtime;
  own.catch(() => {
    if (runtime === own) runtime = null;
  });
  return own;
}

const guard = createRunGuard(quiltorClient.platform.preferences, newRandomId());
const store = createModelStore(
  guardedRuntime(
    {
      load: async (onProgress, signal) => (await loaded()).load(onProgress, signal),
      isCached: async () => (await loaded()).isCached(),
      remove: async () => (await loaded()).remove(),
    },
    guard,
  ),
);
const executor = createWebllmExecutor(store, { grammar: true });

/**
 * The in-browser engine, registered when the server reports instance.clientAi. It has a model on
 * this device, so it must say everything a slot can (F-676s6-3).
 */
export const WEBLLM_SLOT: Required<ClientEngineSlot> = {
  executor,
  resumeExecutor: createResumeExecutor(executor, guard),
  wire: () => ({ kind: "webllm", grammar: true, model: MODEL_ID }),
  Panel: createWebllmPanel(store, guard),
  waiting: {
    subscribe: (listener) => store.subscribe(listener),
    get: () => store.getState().phase === "waiting",
  },
  downloading: {
    subscribe: (listener) => store.subscribe(listener),
    get: () => store.getState().phase === "downloading",
  },
  removing: {
    subscribe: (listener) => store.subscribe(listener),
    get: () => store.getState().phase === "removing",
  },
  unready: {
    subscribe: (listener) => store.subscribe(listener),
    get: () => lacksModel(store.getState()),
  },
};
