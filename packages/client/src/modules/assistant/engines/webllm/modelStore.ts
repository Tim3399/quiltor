import { untilAborted, within } from "../../boundedWait";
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
  /** `onDevice`: the model lies there and is only being loaded. */
  | { phase: "downloading"; progress: number; onDevice?: boolean }
  | { phase: "ready" }
  /** The GPU is away after a reset; a ticket waits for it before loading again (T-433). */
  | { phase: "waiting"; again: boolean }
  /** The author has it removed; a download asked for meanwhile has its own phase (F-676s4-2). */
  | { phase: "removing" }
  /**
   * `onDevice`: the model lies there, so its load may be tried again.
   * `failed`: what did, where it was no load: the removal, or the question whether the model is there.
   */
  | { phase: "error"; message: string; onDevice?: boolean; failed?: "removal" | "question" };

/** The message of a load given up because it did not answer; the author gets words for it. */
export const LOAD_SILENT = "the model load did not answer";
/** The same for a download that brought no further piece: that is the connection, not the browser. */
export const DOWNLOAD_SILENT = "the model download made no progress";
/** The message of a removal given up because it did not end; the author gets words for it. */
export const REMOVE_SILENT = "the model removal did not end";

/**
 * How long a load of a model that lies on this device may go without a sign (F-576s6-1). web-llm
 * asks the worker for the GPU without a deadline, so a load may never return, and every later ticket
 * would wait for the same one. By silence, not by total time, for a slow device takes long and says
 * so. Below the time a ticket has, so the ticket can say why. Placeholder, not measured.
 */
export const LOAD_SILENCE_MS = 90_000;

/**
 * The same while something is still to be downloaded (T-676). A sign comes only with each finished
 * piece, up to about 200 MB, so this leaves a slow line its time; a load that is given up wrongly
 * goes on from the pieces it has. Placeholder, not measured.
 */
export const DOWNLOAD_SILENCE_MS = 20 * 60_000;

/**
 * How long the deletion may take. web-llm looks a file list up first and fetches it without a
 * deadline when it is not stored yet, so on a stalled line the deletion may never return, and every
 * later load waits for it. Placeholder, not measured.
 */
export const REMOVE_LIMIT_MS = 60_000;

/**
 * How long the cache may take to say what a failed removal has left. Without an answer the model
 * counts as not there until the next question. Placeholder, not measured.
 */
export const LEFT_LIMIT_MS = 5_000;

/** Why a load ends that the author's removal of the model overtook. */
const REMOVED = "model not loaded";

/**
 * No model on this device: not downloaded, being removed, or its download runs or failed. A model
 * that lies there and whose load runs or failed can be asked: the request loads it, or tries again
 * (T-288).
 */
export function lacksModel(state: ModelState): boolean {
  if (state.phase === "absent" || state.phase === "removing") return true;
  return (state.phase === "downloading" || state.phase === "error") && !state.onDevice;
}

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
  /** Ends a load or the engine and deletes the model from the browser's storage. */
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
  let loading: { engine: Promise<WebllmEngine>; given: AbortController } | null = null;
  /**
   * The end of an engine, or of the model itself. No load starts before it is over (T-676): beside
   * an old engine a new one would be a second GPU context, and beside the removal it would write
   * into the cache that is being deleted.
   */
  let ending: Promise<void> | null = null;
  let removing: Promise<void> | null = null;
  /** Counts the loads and ends begun, so an answer of the cache asked before one is not used. */
  let moves = 0;
  const listeners = new Set<() => void>();
  const set = (next: ModelState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const quiet = () => state.phase === "cached" && state.quiet;

  /** What the cache has just said, while nothing loads or ends. */
  const learn = (cached: boolean) => {
    if (state.phase === "waiting") return;
    // Why something failed stays said; only whether the model is there may change. A "no" does not
    // end a failed removal: one missing piece is a "no", and the others may still lie there. A
    // question that failed is over with the first answer (F-676s5-1, F-676s5-4).
    if (state.phase === "error" && state.failed !== "question")
      set({
        phase: "error",
        message: state.message,
        ...(state.failed ? { failed: state.failed } : {}),
        ...(cached ? { onDevice: true } : {}),
      });
    else set(cached ? { phase: "cached", quiet: quiet() } : { phase: "absent" });
  };

  // Asks once per load to keep the download of a few gigabytes. A wish, not a condition: a refusal
  // changes nothing, and nobody waits for the answer, which Firefox gives only once the author has
  // answered its prompt (T-585).
  const askToPersist = () => {
    void (async () => storage?.persist?.())().catch(() => {});
  };

  const end = (work: () => Promise<void>): Promise<void> => {
    const before = ending;
    moves += 1;
    const own: Promise<void> = (before ? before.then(work) : work()).then(() => {
      if (ending === own) ending = null;
    });
    ending = own;
    return own;
  };

  /** `cached`: the caller has just found the model on this device. */
  const load = (cached = false) => {
    if (loading) return loading.engine;
    moves += 1;
    const given = new AbortController();
    const run = async () => {
      // Also while it waits: the author sees the click, and no button offers a second one.
      let onDevice = cached;
      const here = () => (onDevice ? { onDevice: true } : {});
      set({ phase: "downloading", progress: 0, ...here() });
      if (ending) await ending;
      given.signal.throwIfAborted();
      askToPersist();
      let silence: ReturnType<typeof setTimeout> | undefined;
      let over = false;
      const alive = () => {
        clearTimeout(silence);
        if (over) return;
        const [limit, words] = onDevice
          ? [LOAD_SILENCE_MS, LOAD_SILENT]
          : [DOWNLOAD_SILENCE_MS, DOWNLOAD_SILENT];
        silence = setTimeout(() => given.abort(new Error(words)), limit);
      };
      alive();
      let failure: ModelState | undefined;
      let complete = false;
      const found = (there: boolean) => {
        const news = onDevice !== there;
        onDevice = there;
        // The answer may come after the load has failed: it tells of that failure, too.
        const own = over ? state === failure : state.phase === "downloading";
        if (news && own && !given.signal.aborted) set({ ...state, onDevice: there } as ModelState);
        alive();
      };
      const nowOnDevice = () => {
        complete = true;
        found(true);
      };
      void runtime.isCached().then(
        // "No" takes back what the page thought it knew: then this is a download.
        (cached) => {
          if (cached) nowOnDevice();
          else if (!complete) found(false);
        },
        () => {},
      );
      try {
        const engine = await untilAborted(
          () =>
            runtime.load(({ progress }) => {
              if (given.signal.aborted) return;
              set({ phase: "downloading", progress, ...here() });
              if (progress >= 1) nowOnDevice();
              else alive();
            }, given.signal),
          given.signal,
        );
        set({ phase: "ready" });
        return engine;
      } catch (error) {
        // After a removal the phase is no longer this load's to tell.
        if (loading?.given === given) {
          loading = null;
          failure = { phase: "error", message: message(error), ...here() };
          set(failure);
        }
        throw error;
      } finally {
        over = true;
        clearTimeout(silence);
      }
    };
    const engine = run();
    loading = { engine, given };
    return engine;
  };

  const refresh = async () => {
    if (loading || ending || state.phase === "waiting") return;
    const asked = moves;
    try {
      const cached = await runtime.isCached();
      if (asked === moves) learn(cached);
    } catch (error) {
      // A question that failed takes back nothing the page knows.
      if (asked === moves && state.phase === "unknown")
        set({ phase: "error", message: message(error), failed: "question" });
    }
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    refresh,
    async download() {
      // "Try again" for a model the page knows to lie there.
      await load(state.phase === "cached" || (state.phase === "error" && !!state.onDevice));
    },
    async engine() {
      for (;;) {
        if (loading) return loading.engine;
        if (ending) {
          await ending;
          continue;
        }
        const asked = moves;
        const cached = await runtime.isCached();
        if (asked !== moves) continue;
        if (cached) return load(true);
        // Another tab may have removed it: the panel says so and offers the download (F-N23s9-1).
        learn(false);
        return null;
      }
    },
    async discard(engine) {
      const pending = loading;
      if (!pending) return;
      let current: WebllmEngine | null = null;
      try {
        current = await pending.engine;
      } catch {
        return;
      }
      if (current !== engine || loading !== pending) return;
      loading = null;
      const gone = end(async () => {
        try {
          await engine.unload();
        } catch {
          // An engine that lost its pipeline may fail to unload; it is dropped either way.
        }
      });
      set({ phase: "cached", quiet: true });
      await gone;
    },
    setWaiting(waiting, again = false) {
      // A ticket may wait for the GPU with the model removed; its end would call it cached.
      if (waiting) {
        if (state.phase !== "absent" && state.phase !== "removing")
          set({ phase: "waiting", again });
      }
      // The model is on disk; a load that began meanwhile has its own phase.
      // `again` at the end: the GPU is still away, and the next ticket waits on (F-433-5).
      else if (state.phase === "waiting") set({ phase: "cached", quiet: again || undefined });
    },
    remove() {
      // The same removal asked for again; a download asked for since then still follows it.
      if (removing) return removing;
      const pending = loading;
      loading = null;
      // A load still under way ends here, also one that waits for an engine to unload; an engine
      // that is loaded no longer listens to this.
      pending?.given.abort(new Error(REMOVED));
      removing = end(async () => {
        try {
          await (await pending?.engine)?.unload();
        } catch {
          // A load that failed or was ended has nothing to unload.
        }
        let after: ModelState = { phase: "absent" };
        let late: Promise<unknown> | undefined;
        const never = new AbortController().signal;
        try {
          const deletion = runtime.remove().then(() => true);
          const deleted = await within(() => deletion, REMOVE_LIMIT_MS, false, never);
          if (!deleted) {
            after = { phase: "error", message: REMOVE_SILENT, failed: "removal" };
            late = deletion;
          }
        } catch (error) {
          after = { phase: "error", message: message(error), failed: "removal" };
        }
        const given = moves;
        // What a failed removal has left decides whether the model can still be asked. Known before
        // the phase ends, or the drawer would name a next step for a moment (F-676s5-2, F-676s6-1).
        if (after.phase === "error" && !loading) {
          const left = within(() => runtime.isCached(), LEFT_LIMIT_MS, false, never);
          if (await left.catch(() => false)) after = { ...after, onDevice: true };
        }
        removing = null;
        // A download that waited for this has the phase already.
        if (!loading) set(after);
        // One that was given up may still end. Then the model is gone, unless a load or another
        // removal began.
        const gone = () => {
          if (loading || given !== moves) return;
          moves += 1;
          set({ phase: "absent" });
        };
        void late?.then(gone, () => {});
      });
      set({ phase: "removing" });
      return removing;
    },
  };
}
