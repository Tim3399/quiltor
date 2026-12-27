import type { WebllmAppConfig, WebllmEngine, WebllmPackage, WebllmRuntime } from "./webllmTypes";

/** The model T-54 measured (D-42): Qwen3-4B, 4-bit, about 2.5 GB. */
export const MODEL_ID = "Qwen3-4B-q4f16_1-MLC";

/**
 * The context the server plans its prompts for (CLIENT_CONTEXT_TOKENS). WebLLM's own default
 * for this model is smaller, so without it every planning prompt would be too large.
 */
export const CONTEXT_WINDOW_SIZE = 8192;

/** How long an engine may take to unload, and its last answer to arrive, before it is ended. */
const UNLOAD_LIMIT_MS = 5_000;

/**
 * The engine with its worker's end (T-433): `unload` also terminates the worker, whose GPU
 * context otherwise lives on and counts against the host at the next reset. Only after the
 * unload and after every answer still under way, so none is lost; but within a limit, because a
 * broken engine may never finish either. A terminated worker answers nothing any more, so what
 * is still open then is rejected instead of left hanging. The worker is this page's own: another
 * tab has another.
 */
function withWorker(engine: WebllmEngine, worker: Worker): WebllmEngine {
  const open = new Set<Promise<unknown>>();
  let end: (reason: Error) => void = () => {};
  const ended = new Promise<never>((_, reject) => {
    end = reject;
  });
  ended.catch(() => {});
  let unloading: Promise<void> | null = null;
  return {
    chat: {
      completions: {
        create(request) {
          const answer = engine.chat.completions.create(request);
          const settled = answer.then(
            () => {},
            () => {},
          );
          open.add(settled);
          void settled.then(() => open.delete(settled));
          return Promise.race([answer, ended]);
        },
      },
    },
    getMessage: () => Promise.race([engine.getMessage(), ended]),
    interruptGenerate: () => engine.interruptGenerate(),
    unload() {
      unloading ??= (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, UNLOAD_LIMIT_MS);
        });
        try {
          // Each on its own: an unload that fails or throws at once ends no answer early (F-433-3, -4).
          const unloaded = (async () => engine.unload())();
          await Promise.race([Promise.allSettled([unloaded, ...open]), limit]);
          await Promise.race([unloaded, limit]);
        } finally {
          clearTimeout(timer);
          worker.terminate();
          end(new Error("ModelNotLoadedError: the worker of this engine was ended"));
        }
      })();
      return unloading;
    },
  };
}

/**
 * The package removes the files the model's index lists and leaves the index itself,
 * tensor-cache.json (T-280). Every entry below the model's address goes; others stay.
 */
async function forgetModelIndex(appConfig: WebllmAppConfig) {
  const model = appConfig.model_list.find((record) => record.model_id === MODEL_ID)?.model;
  if (!model || !globalThis.caches) return;
  const cache = await caches.open("webllm/model");
  const below = `${model.replace(/\/$/, "")}/`;
  const left = (await cache.keys()).filter((request) => request.url.startsWith(below));
  await Promise.all(left.map((request) => cache.delete(request)));
}

/**
 * The runtime of one model on the package: loaded in a web worker so inference never blocks
 * the page, from the package's own model catalog.
 */
export function createWebllmRuntime(
  webllm: WebllmPackage,
  createWorker: () => Worker,
): WebllmRuntime {
  const appConfig = webllm.prebuiltAppConfig;
  return {
    async load(onProgress, signal) {
      signal?.throwIfAborted();
      const worker = createWorker();
      // A load that is given up may never return: its worker ends with the abort (T-576).
      const end = () => worker.terminate();
      signal?.addEventListener("abort", end, { once: true });
      try {
        const engine = await webllm.CreateWebWorkerMLCEngine(
          worker,
          MODEL_ID,
          { appConfig, initProgressCallback: onProgress },
          { context_window_size: CONTEXT_WINDOW_SIZE },
        );
        return withWorker(engine, worker);
      } catch (error) {
        worker.terminate();
        throw error;
      } finally {
        signal?.removeEventListener("abort", end);
      }
    },
    isCached: () => webllm.hasModelInCache(MODEL_ID, appConfig),
    async remove() {
      await webllm.deleteModelAllInfoInCache(MODEL_ID, appConfig);
      await forgetModelIndex(appConfig);
    },
  };
}
