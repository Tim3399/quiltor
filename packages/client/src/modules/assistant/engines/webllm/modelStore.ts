import { untilAborted } from "../../boundedWait";
import type { WebllmEngine, WebllmRuntime } from "./webllmTypes";

// The in-browser model's life in this tab (T-61 part 7): is it on disk, is it downloading, is
// it loaded. Shared by the executor, which needs a loaded engine, and the panel, which shows
// the download and the remove button.

export type ModelState =
  | { phase: "unknown" }
  | { phase: "absent" }
  /**
   * `quiet`: not told. Set when an engine is dropped -- for a lost GPU, a context overflow or a
   * second broken engine alike, where the job's own error or the wait says what happened -- and
   * at the end of a wait whose absence is not over (T-433). Kept until the phase changes.
   */
  | { phase: "cached"; quiet?: boolean }
  | { phase: "downloading"; progress: number }
  | { phase: "ready" }
  /** The GPU is away after a reset; a ticket waits for it before loading again (T-433). */
  | { phase: "waiting"; again: boolean }
  | { phase: "error"; message: string };

/** The message of a load given up because it did not answer; the author gets words for it. */
export const LOAD_SILENT = "the model load did not answer";

/**
 * How long a load of a model that lies on this device may go without a sign (F-576s6-1). web-llm
 * asks the worker for the GPU without a deadline, so a load may never return, and every later ticket
 * would wait for the same one. By silence, not by total time, for a slow device takes long and says
 * so. Below the time a ticket has, so the ticket can say why. A download is not held to it: one
 * piece on a slow line may take longer. Placeholder, not measured.
 */
export const LOAD_SILENCE_MS = 90_000;

type StorageLike = { persist?: () => Promise<boolean> };

export interface ModelStore {
  getState(): ModelState;
  subscribe(listener: () => void): () => void;
  /** Asks the cache whether the model is on disk; does nothing once a load has begun. */
  refresh(): Promise<void>;
  /** Downloads (or reads from the cache) and loads the model. */
  download(): Promise<void>;
  /** The loaded engine, loading a cached model first; null while the model is not on disk. */
  engine(): Promise<WebllmEngine | null>;
  /**
   * Drops an engine that can no longer generate (T-362), so the next `engine()` loads a fresh
   * one from the cache. Does nothing when the store has moved on to another engine already.
   */
  discard(engine: WebllmEngine): Promise<void>;
  /** Whether a ticket waits for the GPU, for the panel to say so (T-433). */
  setWaiting(waiting: boolean, again?: boolean): void;
  /** Unloads the engine and deletes the model from the browser's storage. */
  remove(): Promise<void>;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createModelStore(
  runtime: WebllmRuntime,
  storage: StorageLike | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator.storage,
): ModelStore {
  let state: ModelState = { phase: "unknown" };
  let loading: Promise<WebllmEngine> | null = null;
  const listeners = new Set<() => void>();
  const set = (next: ModelState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const quiet = () => state.phase === "cached" && state.quiet;

  // Asks once per load to keep the download of a few gigabytes. A wish, not a condition: a refusal
  // changes nothing, and nobody waits for the answer, which Firefox gives only once the author has
  // answered its prompt (T-585).
  const askToPersist = () => {
    void (async () => storage?.persist?.())().catch(() => {});
  };

  const load = () => {
    loading ??= (async () => {
      askToPersist();
      set({ phase: "downloading", progress: 0 });
      const given = new AbortController();
      let silence: ReturnType<typeof setTimeout> | undefined;
      let onDevice = false;
      let over = false;
      const alive = () => {
        clearTimeout(silence);
        if (over || !onDevice) return;
        silence = setTimeout(() => given.abort(new Error(LOAD_SILENT)), LOAD_SILENCE_MS);
      };
      const nowOnDevice = () => {
        onDevice = true;
        alive();
      };
      void runtime.isCached().then(
        (cached) => cached && nowOnDevice(),
        () => {},
      );
      try {
        const engine = await untilAborted(
          () =>
            runtime.load(({ progress }) => {
              if (given.signal.aborted) return;
              set({ phase: "downloading", progress });
              if (progress >= 1) nowOnDevice();
              else alive();
            }, given.signal),
          given.signal,
        );
        set({ phase: "ready" });
        return engine;
      } catch (error) {
        loading = null;
        set({ phase: "error", message: message(error) });
        throw error;
      } finally {
        over = true;
        clearTimeout(silence);
      }
    })();
    return loading;
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async refresh() {
      if (loading || state.phase === "waiting") return;
      try {
        const cached = await runtime.isCached();
        if (!loading && state.phase !== ("waiting" as ModelState["phase"]))
          set(cached ? { phase: "cached", quiet: quiet() } : { phase: "absent" });
      } catch (error) {
        if (!loading) set({ phase: "error", message: message(error) });
      }
    },
    async download() {
      await load();
    },
    async engine() {
      if (loading) return loading;
      if (!(await runtime.isCached())) return null;
      return load();
    },
    async discard(engine) {
      const pending = loading;
      if (!pending) return;
      let current: WebllmEngine | null = null;
      try {
        current = await pending;
      } catch {
        return;
      }
      if (current !== engine || loading !== pending) return;
      loading = null;
      set({ phase: "cached", quiet: true });
      try {
        await engine.unload();
      } catch {
        // An engine that lost its pipeline may fail to unload; it is dropped either way.
      }
    },
    setWaiting(waiting, again = false) {
      if (waiting) set({ phase: "waiting", again });
      // The model is on disk; a load that began meanwhile has its own phase.
      // `again` at the end: the GPU is still away, and the next ticket waits on (F-433-5).
      else if (state.phase === "waiting") set({ phase: "cached", quiet: again || undefined });
    },
    async remove() {
      const pending = loading;
      loading = null;
      if (pending) {
        try {
          await (await pending).unload();
        } catch {
          // A load that failed has nothing to unload.
        }
      }
      try {
        await runtime.remove();
        set({ phase: "absent" });
      } catch (error) {
        set({ phase: "error", message: message(error) });
      }
    },
  };
}
