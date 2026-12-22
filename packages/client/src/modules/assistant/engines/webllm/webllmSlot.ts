import { quiltorClient } from "../../../../platform";
import type { ClientEngineSlot } from "../registry";
import { createModelStore } from "./modelStore";
import { createResumeExecutor } from "./resumeExecutor";
import { createRunGuard, guardedRuntime } from "./runGuard";
import { createWebllmExecutor } from "./webllmExecutor";
import { createWebllmRuntime } from "./webllmRuntime";
import type { WebllmPackage, WebllmRuntime } from "./webllmTypes";
import { createWebllmPanel } from "./WebllmPanel";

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

/** `randomUUID` exists on secure origins only, and this module loads on every one. */
function pageId(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(36)).join(
    "",
  );
}

const guard = createRunGuard(quiltorClient.platform.preferences, pageId());
const store = createModelStore(
  guardedRuntime(
    {
      load: async (onProgress) => (await loaded()).load(onProgress),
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
  wire: () => ({ kind: "webllm", grammar: true }),
  Panel: createWebllmPanel(store, guard),
  waiting: {
    subscribe: (listener) => store.subscribe(listener),
    get: () => store.getState().phase === "waiting",
  },
};
