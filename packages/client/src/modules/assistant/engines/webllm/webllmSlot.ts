import { quiltorClient } from "../../../../platform";
import { newRandomId } from "../../../../shared/pageLocks";
import type { ClientEngineSlot } from "../registry";
import { createModelStore } from "./modelStore";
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
      () => new Worker(new URL("./webllm.worker.ts", import.meta.url), { type: "module" }),
    ),
  );
  return runtime;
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

/** The in-browser engine, registered when the server reports instance.clientAi. */
export const WEBLLM_SLOT: ClientEngineSlot = {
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
  // No model on this device: not downloaded, still downloading, or the load failed.
  unready: {
    subscribe: (listener) => store.subscribe(listener),
    get: () => ["absent", "downloading", "error"].includes(store.getState().phase),
  },
};
