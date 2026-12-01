import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHistoryState } from "./useHistoryState";

describe("useHistoryState", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("undoes grouped changes and redoes them", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { result } = renderHook(() => useHistoryState<{ text: string }>());
    act(() => result.current.load({ text: "Anfang" }));
    act(() => result.current.change({ text: "Erste Änderung" }));
    act(() => result.current.change({ text: "Erste Änderung, weitergeschrieben" }));
    expect(result.current.value?.text).toBe("Erste Änderung, weitergeschrieben");
    act(() => result.current.undo());
    expect(result.current.value?.text).toBe("Anfang");
    act(() => result.current.redo());
    expect(result.current.value?.text).toBe("Erste Änderung, weitergeschrieben");
  });

  it("keeps a discrete step separate from fast typing before and after it", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { result } = renderHook(() => useHistoryState<{ text: string }>());

    act(() => result.current.load({ text: "Anfang" }));
    act(() => result.current.change({ text: "Schnelle Eingabe" }));
    act(() => vi.advanceTimersByTime(100));
    act(() => result.current.change({ text: "Toolbar-Kommando" }, { separateHistoryStep: true }));
    act(() => vi.advanceTimersByTime(100));
    act(() => result.current.change({ text: "Text nach Kommando" }));
    act(() => vi.advanceTimersByTime(100));
    act(() => result.current.change({ text: "Text nach Kommando, weiter" }));

    act(() => result.current.undo());
    expect(result.current.value?.text).toBe("Toolbar-Kommando");
    act(() => result.current.undo());
    expect(result.current.value?.text).toBe("Schnelle Eingabe");
    act(() => result.current.undo());
    expect(result.current.value?.text).toBe("Anfang");

    act(() => result.current.redo());
    expect(result.current.value?.text).toBe("Schnelle Eingabe");
    act(() => result.current.redo());
    expect(result.current.value?.text).toBe("Toolbar-Kommando");
    act(() => result.current.redo());
    expect(result.current.value?.text).toBe("Text nach Kommando, weiter");
  });

  it("records a discrete step separately even right after loading", () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const { result } = renderHook(() => useHistoryState<{ text: string }>());

    act(() => result.current.load({ text: "Anfang" }));
    act(() => result.current.change({ text: "Kommando" }, { separateHistoryStep: true }));
    act(() => result.current.change({ text: "Danach geschrieben" }));

    act(() => result.current.undo());
    expect(result.current.value?.text).toBe("Kommando");
    act(() => result.current.undo());
    expect(result.current.value?.text).toBe("Anfang");
  });

  it("reports whether there is something to undo or redo after every action", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { result } = renderHook(() => useHistoryState<{ text: string }>());
    const availability = () => [result.current.canUndo, result.current.canRedo];

    expect(availability()).toEqual([false, false]);
    act(() => result.current.load({ text: "Anfang" }));
    expect(availability()).toEqual([false, false]);
    act(() => result.current.change({ text: "Eins" }));
    expect(availability()).toEqual([true, false]);
    act(() => result.current.undo());
    expect(availability()).toEqual([false, true]);
    act(() => result.current.redo());
    expect(availability()).toEqual([true, false]);
    act(() => result.current.undo());
    act(() => result.current.change({ text: "Anders" }));
    expect(availability()).toEqual([true, false]);
    act(() => result.current.clear());
    expect(availability()).toEqual([false, false]);
    expect(result.current.value).toBeNull();
  });

  it("keeps at most 80 steps and drops the oldest first", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { result } = renderHook(() => useHistoryState<{ text: string }>());
    act(() => result.current.load({ text: "Schritt 0" }));
    for (let step = 1; step <= 90; step += 1) {
      act(() => result.current.change({ text: `Schritt ${step}` }, { separateHistoryStep: true }));
    }

    let undone = 0;
    while (result.current.canUndo) {
      act(() => result.current.undo());
      undone += 1;
    }

    expect(undone).toBe(80);
    expect(result.current.value?.text).toBe("Schritt 10");
  });

  it("takes a change before any load as the start, with nothing to undo", () => {
    const { result } = renderHook(() => useHistoryState<{ text: string }>());
    act(() => result.current.change({ text: "Vor dem Laden" }));

    expect(result.current.value?.text).toBe("Vor dem Laden");
    expect([result.current.canUndo, result.current.canRedo]).toEqual([false, false]);
  });

  it("forgets the history when another document is loaded", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const { result } = renderHook(() => useHistoryState<{ text: string }>());
    act(() => result.current.load({ text: "Anfang" }));
    act(() => result.current.change({ text: "Eins" }));
    act(() => result.current.undo());
    expect([result.current.canUndo, result.current.canRedo]).toEqual([false, true]);

    act(() => result.current.load({ text: "Andere Welt" }));

    expect([result.current.canUndo, result.current.canRedo]).toEqual([false, false]);
  });

  it("updates from the state as it is, so two updates between two renders both land (T-454)", () => {
    const { result } = renderHook(() => useHistoryState<{ text: string; note: string }>());
    act(() => result.current.load({ text: "", note: "" }));
    act(() => {
      result.current.update((latest) => ({ ...latest, text: "Text" }));
      result.current.update((latest) => ({ ...latest, note: "Notiz" }));
    });
    expect(result.current.value).toEqual({ text: "Text", note: "Notiz" });
  });

  it("opens no step for an update that changes nothing, and none without a value", () => {
    const { result } = renderHook(() => useHistoryState<{ text: string }>());
    const update = vi.fn((latest: { text: string }) => latest);
    act(() => result.current.update(update));
    expect(update).not.toHaveBeenCalled();
    expect(result.current.value).toBeNull();
    act(() => result.current.load({ text: "Anfang" }));
    act(() => result.current.update(update));
    expect(update).toHaveBeenCalled();
    expect(result.current.canUndo).toBe(false);
  });

  it("counts an epoch for every text from outside and for nothing else", () => {
    const { result } = renderHook(() => useHistoryState<{ text: string }>());
    const epochs: number[] = [];
    const step = (run: () => void) => {
      act(run);
      epochs.push(result.current.epoch);
    };
    step(() => result.current.load({ text: "a" }));
    step(() => result.current.undo());
    step(() => result.current.redo());
    step(() => result.current.change({ text: "b" }, { separateHistoryStep: true }));
    step(() => result.current.update(() => ({ text: "c" }), { separateHistoryStep: true }));
    step(() => result.current.undo());
    step(() => result.current.redo());
    step(() => result.current.change({ text: "d" }, { replacesText: true }));
    step(() => result.current.update(() => ({ text: "e" }), { replacesText: true }));
    step(() => result.current.clear());
    expect(epochs).toEqual([1, 1, 1, 1, 1, 2, 3, 4, 5, 6]);
  });

  it("drops an update meant for another epoch", () => {
    const { result } = renderHook(() => useHistoryState<{ text: string }>());
    act(() => result.current.load({ text: "a" }));
    const { epoch } = result.current;
    act(() => {
      result.current.load({ text: "b" });
      result.current.update(() => ({ text: "alt" }), { onlyInEpoch: epoch });
    });
    expect(result.current.value).toEqual({ text: "b" });
    act(() => result.current.update(() => ({ text: "neu" }), { onlyInEpoch: epoch + 1 }));
    expect(result.current.value).toEqual({ text: "neu" });
  });
});
