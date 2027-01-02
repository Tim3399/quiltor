import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider, translateUiMessage } from "../../../../i18n";
import { createGpuWatch } from "./gpuReturn";
import {
  createModelStore,
  DOWNLOAD_SILENT,
  LOAD_SILENT,
  type ModelState,
  type ModelStore,
  REMOVE_SILENT,
} from "./modelStore";
import { createWebllmPanel } from "./WebllmPanel";
import type { WebllmEngine } from "./webllmTypes";

function storeIn(state: ModelState): ModelStore {
  return {
    getState: () => state,
    subscribe: () => () => {},
    refresh: vi.fn(async () => {}),
    download: vi.fn(async () => {}),
    engine: vi.fn(async () => null),
    discard: vi.fn(async () => {}),
    setWaiting: vi.fn(),
    remove: vi.fn(async () => {}),
  };
}

function renderPanel(store: ModelStore) {
  const Panel = createWebllmPanel(store);
  return render(
    <I18nProvider>
      <Panel />
    </I18nProvider>,
  );
}

describe("WebLLM panel (T-61 part 7)", () => {
  it("offers the download while the model is not on this device", () => {
    const store = storeIn({ phase: "absent" });
    renderPanel(store);
    expect(store.refresh).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Modell herunterladen" }));
    expect(store.download).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Modell entfernen" })).not.toBeInTheDocument();
  });

  it.each([
    [{ phase: "absent" }, 1],
    [{ phase: "cached" }, 1],
    [{ phase: "ready" }, 0],
    [{ phase: "removing" }, 0],
    [{ phase: "error", message: "no GPU" }, 1],
    [{ phase: "error", message: "no GPU", onDevice: true }, 1],
  ] as const)("asks the cache again on focus from %o (T-288)", (state, times) => {
    const store = storeIn(state);
    const view = renderPanel(store);
    vi.mocked(store.refresh).mockClear();
    fireEvent(window, new Event("focus"));
    expect(store.refresh).toHaveBeenCalledTimes(times);
    view.unmount();
  });

  it.each([
    ["load that stopped answering (F-576s6-1)", LOAD_SILENT, "webllmLoadSilent"],
    ["download that stands still (T-676)", DOWNLOAD_SILENT, "webllmDownloadSilent"],
    ["removal that did not end (T-676)", REMOVE_SILENT, "webllmRemoveSilent"],
  ] as const)("words a %s, and offers the download again", (_, message, words) => {
    const store = storeIn({ phase: "error", message });
    renderPanel(store);
    expect(screen.getByText(translateUiMessage("de", words))).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(message))).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Modell herunterladen" }));
    expect(store.download).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a load", undefined],
    ["a removal", "removal"],
  ] as const)(
    "offers to load the model that is still there after %s failed (F-676s6-2)",
    (_, failed) => {
      const store = storeIn({ phase: "error", message: "busy", onDevice: true, failed });
      renderPanel(store);
      expect(screen.queryByRole("button", { name: "Modell herunterladen" })).toBeNull();
      expect(screen.getByRole("button", { name: "Modell entfernen" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Modell laden" }));
      expect(store.download).toHaveBeenCalledTimes(1);
    },
  );

  it("shows a removal that runs, politely and without a second button (F-676s4-2)", () => {
    renderPanel(storeIn({ phase: "removing" }));
    expect(screen.getByRole("progressbar", { name: "Entferne das Modell …" })).toHaveAttribute(
      "data-indeterminate",
      "true",
    );
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it.each([
    ["a removal", "removal", "Das Modell ließ sich nicht entfernen: Failed to fetch"],
    ["a load", undefined, "Das Modell ließ sich nicht laden: Failed to fetch"],
    [
      "a question",
      "question",
      "Ob das Modell auf diesem Gerät liegt, ließ sich nicht prüfen: Failed to fetch",
    ],
  ] as const)("says that %s failed (F-676s4-3, F-676s5-4)", (_, failed, words) => {
    renderPanel(storeIn({ phase: "error", message: "Failed to fetch", failed }));
    expect(screen.getByText(words)).toBeInTheDocument();
  });

  it("says that the page ended at work and loads only on a click (T-585)", () => {
    const guard = {
      check: vi.fn(async () => true),
      interrupted: () => true,
      subscribe: () => () => {},
    };
    const text = translateUiMessage("de", "webllmInterrupted");
    const cached = storeIn({ phase: "cached" });
    const absent = storeIn({ phase: "absent" });
    for (const [store, name] of [
      [cached, "Erneut versuchen"],
      [absent, "Modell herunterladen"],
    ] as const) {
      const Panel = createWebllmPanel(store, guard);
      render(<Panel />, { wrapper: I18nProvider });
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(guard.check).toHaveBeenCalled();
      expect(store.download).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name }));
      expect(store.download).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it("shows the download's progress", () => {
    renderPanel(storeIn({ phase: "downloading", progress: 0.42 }));
    expect(screen.getByText("42%")).toBeInTheDocument();
  });

  it("moves instead of standing at 0 or 100 percent while nothing is countable (T-530)", () => {
    for (const progress of [0, 0.004, 1]) {
      const { unmount } = renderPanel(storeIn({ phase: "downloading", progress }));
      const bar = screen.getByRole("progressbar", { name: "Lade das Modell …" });
      expect(bar).toHaveAttribute("data-indeterminate", "true");
      expect(bar).not.toHaveAttribute("aria-valuenow");
      expect(screen.queryByText(/%/)).not.toBeInTheDocument();
      unmount();
    }
  });

  it("shows a loaded model as a quiet status line, not a box (T-275-F6)", () => {
    const { container } = renderPanel(storeIn({ phase: "ready" }));
    expect(container.querySelector(".ui-alert, .webllm-panel")).toBeNull();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Im Browser · geladen")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Modell entfernen" })).not.toBeInTheDocument();
  });

  it("removes a loaded model from the overflow menu", () => {
    const store = storeIn({ phase: "ready" });
    renderPanel(store);
    fireEvent.click(screen.getByRole("button", { name: "Modell-Aktionen" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Modell entfernen" }));
    expect(store.remove).toHaveBeenCalled();
  });

  it("keeps the box for states that ask for action", () => {
    for (const state of [
      { phase: "absent" },
      { phase: "downloading", progress: 0.1 },
      { phase: "error", message: "x" },
      { phase: "cached" },
    ] as ModelState[]) {
      const { container, unmount } = renderPanel(storeIn(state));
      expect(container.querySelector(".webllm-panel")).not.toBeNull();
      expect(screen.getByText("KI im Browser")).toBeInTheDocument();
      unmount();
    }
  });

  it("says once, as a status, that it waits for the GPU, and asks for nothing (T-433)", () => {
    const store = createModelStore(
      { load: vi.fn(), isCached: async () => true, remove: async () => {} },
      {},
    );
    renderPanel(store);
    act(() => store.setWaiting(true));
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(translateUiMessage("de", "webllmWaiting"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    const before = status.textContent;
    act(() => store.setWaiting(true));
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe(before);
    act(() => store.setWaiting(true, true));
    expect(store.getState()).toEqual({ phase: "waiting", again: true });
    expect(screen.getByRole("status")).toHaveAttribute("aria-live", "off");
    act(() => store.setWaiting(false));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows a wait that was told before without telling it again", () => {
    renderPanel(storeIn({ phase: "waiting", again: false }));
    expect(screen.getByRole("status")).not.toHaveAttribute("aria-live");
    cleanup();
    renderPanel(storeIn({ phase: "waiting", again: true }));
    expect(screen.getByRole("status")).toHaveAttribute("aria-live", "off");
    expect(screen.getByRole("status")).toHaveTextContent(translateUiMessage("de", "webllmWaiting"));
  });

  it("tells nothing between two waits of one absence, however often it opens (F-433-5)", async () => {
    vi.useFakeTimers();
    try {
      let here = false;
      const store = createModelStore(
        { load: vi.fn(), isCached: async () => true, remove: async () => {} },
        {},
      );
      const gpu = createGpuWatch({
        state: async () => (here ? "ready" : "missing"),
        hadAdapter: async () => true,
        onWaiting: (waiting, again) => store.setWaiting(waiting, again),
      });
      const signal = new AbortController().signal;
      const told = () =>
        [...document.querySelectorAll("[role=alert], [role=status]")].filter(
          (region) => region.getAttribute("aria-live") !== "off",
        ).length;
      let view = renderPanel(store);
      const wait = async (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
      await wait(0);
      const first = gpu.back(signal, performance.now() + 20_000);
      await wait(1);
      expect(told()).toBe(1);
      await wait(20_000);
      await first;
      expect(store.getState().phase).toBe("cached");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(told()).toBe(0);
      view.unmount();
      view = renderPanel(store);
      await wait(0);
      expect(told()).toBe(0);
      const second = gpu.back(signal, Number.POSITIVE_INFINITY);
      await wait(1);
      expect(store.getState().phase).toBe("waiting");
      expect(told()).toBe(0);
      here = true;
      await wait(5_000);
      await second;
      expect(store.getState()).toEqual({ phase: "cached" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not tell that a lost engine's model is on disk", async () => {
    const engine = { unload: async () => {} } as unknown as WebllmEngine;
    const store = createModelStore(
      { load: async () => engine, isCached: async () => true, remove: async () => {} },
      {},
    );
    await store.download();
    renderPanel(store);
    await act(() => store.discard(engine));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveAttribute("aria-live", "off");
    expect(screen.getByRole("button", { name: "Modell entfernen" })).toBeInTheDocument();
  });

  it("keeps waiting when the panel opens meanwhile and asks the cache", async () => {
    let answer: (cached: boolean) => void = () => {};
    const isCached = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const store = createModelStore({ load: vi.fn(), isCached, remove: async () => {} }, {});
    const asking = store.refresh();
    store.setWaiting(true);
    answer(true);
    await asking;
    expect(store.getState()).toEqual({ phase: "waiting", again: false });
    await store.refresh();
    expect(isCached).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual({ phase: "waiting", again: false });
  });

  it("leaves a load that began meanwhile its own phase", () => {
    const store = createModelStore(
      { load: () => new Promise(() => {}), isCached: async () => true, remove: async () => {} },
      {},
    );
    store.setWaiting(true);
    store.setWaiting(false);
    expect(store.getState()).toEqual({ phase: "cached" });
  });

  it("offers the remove button for a model on disk that is not loaded", () => {
    renderPanel(storeIn({ phase: "cached" }));
    expect(screen.getByRole("button", { name: "Modell entfernen" })).toBeInTheDocument();
  });
});
