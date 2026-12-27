import {
  ASK_LIMIT_MS,
  currentGpuState,
  GPU_RETURN_LIMIT_MS,
  type GpuState,
  QUICK_MS,
} from "./webgpu";

// This page's GPU as the engine choice sees it (T-448): one state for every caller, so they
// change together. A page loaded while Chromium refused the GPU would otherwise never offer the
// in-browser engine again. Only `missing` is asked again -- on the way back to the tab, on
// opening the assistant, and once each at the two moments the refusal may end; no interval.
// `ready` stays: a later loss belongs to gpuReturn (T-433).

/** Events ask at most this often; each costs one requestAdapter. */
const EVENT_GAP_MS = 5_000;
/** After the first `missing`: where only the device was lost, and where the refusal ends. */
const CHECKS_MS = [QUICK_MS, GPU_RETURN_LIMIT_MS];

let state: GpuState | null = null;
let asking: Promise<GpuState> | null = null;
let lastAsked = Number.NEGATIVE_INFINITY;
let firstMissing: number | null = null;
let watchers = 0;
let generation = 0;
let deadline: ReturnType<typeof setTimeout> | undefined;
let timers: ReturnType<typeof setTimeout>[] = [];
const listeners = new Set<() => void>();

function set(next: GpuState) {
  // Only `missing` is asked again. An answer that comes after another question's takes back none
  // of the others, least of all a `ready` (T-676).
  const open = state === null || state === "silent" || state === "missing";
  if (state === next || !open) return;
  state = next;
  if (next === "missing" && firstMissing === null) {
    firstMissing = performance.now();
    if (watchers > 0) schedule();
  }
  for (const listener of listeners) listener();
}

function ask(): Promise<GpuState> {
  if (asking) return asking;
  lastAsked = performance.now();
  const page = generation;
  const over = () => {
    if (asking !== own) return;
    clearTimeout(deadline);
    asking = null;
  };
  const answered = (found: GpuState) => {
    if (page !== generation) return found;
    over();
    set(found);
    return state ?? found;
  };
  const answer = currentGpuState().then(answered, () => answered("missing"));
  const late = new Promise<GpuState>((resolve) => {
    // Only a page without any answer is told `silent` (T-585), which holds nothing back: `missing`
    // stays what it was. An answer that comes later still counts, but nobody waits for it: a lost
    // question must not keep a page whose GPU came back from asking again (T-676).
    deadline = setTimeout(() => {
      over();
      if (state === null) set("silent");
      resolve(state ?? "silent");
    }, ASK_LIMIT_MS);
  });
  const own = Promise.race([answer, late]);
  asking = own;
  return own;
}

/** Asks again if the GPU is missing, unless a hidden tab or a question just now makes it moot. */
function again(event: boolean) {
  if (watchers === 0 || state !== "missing") return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  if (event && performance.now() - lastAsked < EVENT_GAP_MS) return;
  void ask();
}

function schedule() {
  clear();
  if (firstMissing === null) return;
  const since = performance.now() - firstMissing;
  for (const at of CHECKS_MS) {
    if (at > since) timers.push(setTimeout(() => again(false), at - since));
  }
}

function clear() {
  for (const timer of timers) clearTimeout(timer);
  timers = [];
}

const onVisible = () => {
  if (document.visibilityState === "visible") again(true);
};

/**
 * Keeps the state current while someone may offer the in-browser engine; asks at once if it is
 * not known yet. Returns the end of the watch.
 */
export function watchGpu(): () => void {
  watchers += 1;
  if (watchers === 1) {
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
    schedule();
  }
  if (state === null) void ask();
  const page = generation;
  let ended = false;
  return () => {
    if (ended || page !== generation) return;
    ended = true;
    watchers -= 1;
    if (watchers > 0) return;
    clear();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisible);
    }
  };
}

/** The assistant opened: worth a question while the GPU is missing. */
export function gpuOccasion(): void {
  again(true);
}

export function gpuSnapshot(): GpuState | null {
  return state;
}

export function subscribeGpu(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The state, waiting for the first answer while there is none. */
export async function gpuAnswer(): Promise<GpuState> {
  return state ?? ask();
}

/**
 * Whether this page ever had a hardware adapter; asks, or waits for the question, if unknown. Null
 * where the browser has not answered within ASK_LIMIT_MS: that is not a no (F-576-6).
 */
export async function gpuSeen(): Promise<boolean | null> {
  if (state === null || asking) await ask();
  return state === "silent" ? null : state === "ready";
}

/** For tests: a page that has not asked yet. */
export function forgetGpuPage(): void {
  clear();
  clearTimeout(deadline);
  if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
  // A watch of the page before ends without counting against this one.
  generation += 1;
  state = null;
  asking = null;
  lastAsked = Number.NEGATIVE_INFINITY;
  firstMissing = null;
  watchers = 0;
  listeners.clear();
}
