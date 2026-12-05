import { useCallback, useReducer } from "react";

const COALESCE_WINDOW_MS = 650;
const MAX_HISTORY_ENTRIES = 80;

export interface HistoryChangeOptions {
  separateHistoryStep?: boolean;
  /** The change is not the author's typing: an open editor shows it, whatever it holds (T-454). */
  replacesText?: boolean;
}

export interface HistoryUpdateOptions extends HistoryChangeOptions {
  /** Only while this is still the epoch: a report about a text that was replaced since is void. */
  onlyInEpoch?: number;
}

/**
 * The whole history lives in one state value, so availability (`canUndo`, `canRedo`) is read
 * from state like any other value and the reducer stays pure: the clock is read by `change`
 * and handed in with the action.
 */
interface HistoryState<T> {
  value: T | null;
  past: T[];
  future: T[];
  /** When the last change was recorded; fast typing within the window shares one step. */
  last: number;
  /** The next change opens a step of its own (after a load, an undo/redo, a discrete step). */
  startNewStep: boolean;
  /**
   * Counts the values that came from outside the editors: loads, undo, redo, replacements.
   * Part of the state, so a render always sees the value and its epoch together (T-454).
   */
  epoch: number;
}

type HistoryAction<T> =
  | { type: "load"; value: T }
  | { type: "clear" }
  | {
      type: "change";
      next: (previous: T | null) => T | null;
      now: number;
      separate: boolean;
      replaces: boolean;
      onlyInEpoch?: number;
      skipSame: boolean;
    }
  | { type: "undo" }
  | { type: "redo" };

function emptyHistory<T>(value: T | null, epoch: number): HistoryState<T> {
  return { value, past: [], future: [], last: 0, startNewStep: true, epoch };
}

function reduce<T>(state: HistoryState<T>, action: HistoryAction<T>): HistoryState<T> {
  switch (action.type) {
    case "load":
      return emptyHistory(action.value, state.epoch + 1);
    case "clear":
      return emptyHistory<T>(null, state.epoch + 1);
    case "change": {
      if (action.onlyInEpoch !== undefined && action.onlyInEpoch !== state.epoch) return state;
      const value = action.next(state.value);
      if (value === null || (action.skipSame && value === state.value)) return state;
      const epoch = action.replaces ? state.epoch + 1 : state.epoch;
      if (state.value === null) return { ...state, value, epoch };
      const opensStep =
        action.separate || state.startNewStep || action.now - state.last > COALESCE_WINDOW_MS;
      const past = opensStep ? [...state.past, state.value] : state.past;
      return {
        value,
        epoch,
        past: past.length > MAX_HISTORY_ENTRIES ? past.slice(1) : past,
        future: [],
        last: action.now,
        startNewStep: action.separate,
      };
    }
    case "undo": {
      if (state.value === null || !state.past.length) return state;
      return {
        ...state,
        value: state.past[state.past.length - 1],
        past: state.past.slice(0, -1),
        future: [...state.future, state.value],
        startNewStep: true,
        epoch: state.epoch + 1,
      };
    }
    case "redo": {
      if (state.value === null || !state.future.length) return state;
      return {
        ...state,
        value: state.future[state.future.length - 1],
        past: [...state.past, state.value],
        future: state.future.slice(0, -1),
        startNewStep: true,
        epoch: state.epoch + 1,
      };
    }
  }
}

export function useHistoryState<T>() {
  const [state, dispatch] = useReducer(reduce<T>, null, () => emptyHistory<T>(null, 0));
  const load = useCallback((next: T) => dispatch({ type: "load", value: next }), []);
  // Forget the documents entirely, so no undo can bring back a world that is no longer open.
  const clear = useCallback(() => dispatch({ type: "clear" }), []);
  const change = useCallback(
    (next: T, options?: HistoryChangeOptions) =>
      dispatch({
        type: "change",
        next: () => next,
        now: Date.now(),
        separate: options?.separateHistoryStep === true,
        replaces: options?.replacesText === true,
        skipSame: false,
      }),
    [],
  );
  // From the state as it is, not as it was rendered: two changes between two renders both land.
  // Returning the same object changes nothing; without a value there is nothing to update.
  const update = useCallback(
    (next: (previous: T) => T, options?: HistoryUpdateOptions) =>
      dispatch({
        type: "change",
        next: (previous) => (previous === null ? null : next(previous)),
        now: Date.now(),
        separate: options?.separateHistoryStep === true,
        replaces: options?.replacesText === true,
        onlyInEpoch: options?.onlyInEpoch,
        skipSame: true,
      }),
    [],
  );
  const undo = useCallback(() => dispatch({ type: "undo" }), []);
  const redo = useCallback(() => dispatch({ type: "redo" }), []);
  return {
    value: state.value,
    load,
    clear,
    change,
    update,
    epoch: state.epoch,
    undo,
    redo,
    canUndo: state.past.length > 0,
    canRedo: state.future.length > 0,
  };
}
