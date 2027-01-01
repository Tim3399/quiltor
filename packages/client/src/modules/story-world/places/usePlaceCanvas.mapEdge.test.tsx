import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../i18n";
import type { FigureNode, FigureState } from "../model";
import { atMapEdge } from "./placeCanvasModel";
import { usePlaceCanvas } from "./usePlaceCanvas";

vi.mock("@xyflow/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@xyflow/react")>()),
  useUpdateNodeInternals: () => () => undefined,
  useStoreApi: () => ({ getState: () => ({ nodeLookup: new Map() }) }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// A 1000 x 1000 sheet on a 1000 x 500 surface: the zoom floor is exactly 1.
const sheet: FigureNode = {
  id: "sheet",
  name: "Hafenstadt",
  type: "ort",
  x: 0,
  y: 0,
  mapImageId: "image",
  mapWidth: 1000,
  mapHeight: 1000,
};
const state: FigureState = { nodes: [sheet], edges: [] };

// Stable references: fresh ones on every render would feed the hook's effects forever.
const NONE: never[] = [];
const noop = vi.fn();
const imageUrl = (id: string) => `/${id}`;

function mount() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <I18nProvider>{children}</I18nProvider>
  );
  const view = renderHook(
    () =>
      usePlaceCanvas({
        state,
        places: NONE,
        levelId: "sheet",
        measuring: false,
        measureSelection: NONE,
        measurePoints: NONE,
        onOpenLevel: noop,
        mapImageUrl: imageUrl,
        onExpandMap: noop,
        onPlaceDisplayChange: noop,
        onResizeMap: noop,
        onCropMap: noop,
        adjustingId: undefined,
        levelScale: undefined,
        onChange: noop,
      }),
    { wrapper },
  );
  act(() => view.result.current.onSurfaceResize({ width: 1000, height: 500 }));
  return view;
}

const moveTo = (
  view: {
    result: { current: { onMove: (viewport: { x: number; y: number; zoom: number }) => void } };
  },
  zoom: number,
) => act(() => view.result.current.onMove({ x: 0, y: 0, zoom }));

describe("the map edge hint", () => {
  it("is held to the map by default, with the floor at the sheet", () => {
    const view = mount();
    expect(view.result.current.boundToGround).toBe(true);
    expect(view.result.current.minZoom).toBe(1);
    expect(view.result.current.mapEdgeReached).toBe(false);
  });

  it("sets the floor at the sheet, and never above life size (T-623)", () => {
    const view = mount();
    act(() => view.result.current.onSurfaceResize({ width: 500, height: 400 }));
    expect(view.result.current.minZoom).toBe(0.5);
    // Surface 1440 x 778 over the 1000 x 1000 sheet: wider than the sheet, not as tall. Filling
    // it would take a zoom of 1.44, but the view opens at 1 and the floor must not exceed that.
    act(() => view.result.current.onSurfaceResize({ width: 1440, height: 778 }));
    expect(view.result.current.minZoom).toBe(1);
  });

  it("keeps the minimap's strip free in a fit only once the view is released from the map (T-572)", () => {
    const matchMedia = window.matchMedia;
    // A desktop-wide canvas with a pointer: the minimap is shown.
    window.matchMedia = (() => ({
      matches: false,
      addEventListener: noop,
      removeEventListener: noop,
    })) as never;
    try {
      const view = mount();
      expect(view.result.current.fitViewOptions.padding).toBe(0.12);
      act(() => view.result.current.setBoundToGround(false));
      expect(view.result.current.fitViewOptions.padding).toEqual({
        x: 0.12,
        top: 0.12,
        bottom: "174px",
      });
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  it("reserves the strip of the minimap as it stands after the window changed its width (T-407)", () => {
    const matchMedia = window.matchMedia;
    let width = 1440;
    const matches = (query: string) => width <= Number(query.match(/max-width: (\d+)px/)?.[1]);
    // Per query, as in a browser: a query calls its own listeners, and only when it flips.
    const listeners = new Map<string, Set<() => void>>();
    const listenersOf = (query: string) => {
      const known = listeners.get(query) ?? new Set();
      listeners.set(query, known);
      return known;
    };
    window.matchMedia = ((query: string) => ({
      get matches() {
        return matches(query);
      },
      addEventListener: (_: string, listener: () => void) => listenersOf(query).add(listener),
      removeEventListener: (_: string, listener: () => void) => listenersOf(query).delete(listener),
    })) as never;
    const resize = (next: number) =>
      act(() => {
        const before = [...listeners.keys()].filter(matches);
        width = next;
        for (const [query, own] of listeners) {
          if (before.includes(query) !== matches(query)) for (const listener of own) listener();
        }
      });
    try {
      const view = mount();
      act(() => view.result.current.setBoundToGround(false));
      const wide = { x: 0.12, top: 0.12, bottom: "174px" };
      expect(view.result.current.fitViewOptions.padding).toEqual(wide);
      resize(800);
      expect(view.result.current.fitViewOptions.padding).toEqual({ ...wide, bottom: "129px" });
      resize(700);
      expect(view.result.current.fitViewOptions.padding).toBe(0.12);
      resize(1440);
      expect(view.result.current.fitViewOptions.padding).toEqual(wide);
      view.unmount();
      expect([...listeners.values()].map((own) => own.size)).toEqual([0, 0]);
    } finally {
      window.matchMedia = matchMedia;
    }
  });

  it("keeps the tier of the zoom just under a boundary, on a move as on init (T-398)", () => {
    const view = mount();
    act(() => view.result.current.onInit({ getZoom: () => 0.67996 } as never));
    expect(view.result.current.zoomTier).toBe("compact");
    moveTo(view, 0.67996);
    expect(view.result.current.zoomTier).toBe("compact");
  });

  it("appears when a zoom-out arrives at the edge, and not before", () => {
    const view = mount();
    moveTo(view, 2);
    expect(view.result.current.mapEdgeReached).toBe(false);
    moveTo(view, 1.2);
    expect(view.result.current.mapEdgeReached).toBe(false);
    moveTo(view, 1);
    expect(view.result.current.mapEdgeReached).toBe(true);
  });

  it("does not repeat itself while the view rests on the edge", () => {
    vi.useFakeTimers();
    const view = mount();
    moveTo(view, 1);
    expect(view.result.current.mapEdgeReached).toBe(true);
    act(() => vi.advanceTimersByTime(7000));
    expect(view.result.current.mapEdgeReached).toBe(false);
    moveTo(view, 1);
    expect(view.result.current.mapEdgeReached).toBe(false);
  });

  it("stays silent for a view that opened on the edge", () => {
    const view = mount();
    act(() => view.result.current.onInit({ getZoom: () => 1 } as never));
    moveTo(view, 1);
    expect(view.result.current.mapEdgeReached).toBe(false);
  });

  it("stays silent when the fit that frames an entered level lands on the edge (T-572)", async () => {
    vi.useFakeTimers();
    const pin: FigureNode = {
      id: "pin",
      name: "Kai",
      type: "ort",
      x: 0,
      y: 0,
      parentPlaceId: "sheet",
      mapU: 0.5,
      mapV: 0.5,
    };
    const held: FigureState = { nodes: [sheet, pin], edges: [] };
    const onLevel = [pin];
    const wrapper = ({ children }: { children: ReactNode }) => (
      <I18nProvider>{children}</I18nProvider>
    );
    const view = renderHook(
      ({ levelId }: { levelId: string | undefined }) =>
        usePlaceCanvas({
          state: held,
          places: onLevel,
          levelId,
          measuring: false,
          measureSelection: NONE,
          measurePoints: NONE,
          onOpenLevel: noop,
          mapImageUrl: imageUrl,
          onExpandMap: noop,
          onPlaceDisplayChange: noop,
          onResizeMap: noop,
          onCropMap: noop,
          adjustingId: undefined,
          levelScale: undefined,
          onChange: noop,
        }),
      { wrapper, initialProps: { levelId: undefined as string | undefined } },
    );
    act(() => view.result.current.onSurfaceResize({ width: 1000, height: 500 }));
    // Like React Flow 12, the fit is queued: fitView() returns a promise, the view moves later
    // and the promise settles right after that move. The flag must hold until then.
    const fitView = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          setTimeout(() => {
            view.result.current.onMove({ x: 0, y: 0, zoom: 1 });
            resolve(true);
          }, 16);
        }),
    );
    act(() => view.result.current.onInit({ getZoom: () => 2, fitView } as never));

    view.rerender({ levelId: "sheet" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(fitView).toHaveBeenCalledOnce();
    expect(view.result.current.mapEdgeReached).toBe(false);
    // The view rests on the edge it was fitted to: a move there is no arrival either.
    moveTo(view, 1);
    expect(view.result.current.mapEdgeReached).toBe(false);
    // Moving away and against the edge again is an arrival like any other.
    moveTo(view, 1.5);
    moveTo(view, 1);
    expect(view.result.current.mapEdgeReached).toBe(true);
  });

  it("goes as soon as the view leaves the edge", () => {
    const view = mount();
    moveTo(view, 1);
    moveTo(view, 1.5);
    expect(view.result.current.mapEdgeReached).toBe(false);
  });

  it("lets go of the map when the view is no longer limited, and says nothing further out", () => {
    const view = mount();
    moveTo(view, 1);
    act(() => view.result.current.setBoundToGround(false));
    expect(view.result.current.mapEdgeReached).toBe(false);
    expect(view.result.current.minZoom).toBeUndefined();
    expect(view.result.current.translateExtent).toBeUndefined();
    moveTo(view, 0.4);
    expect(view.result.current.mapEdgeReached).toBe(false);
  });
});

describe("atMapEdge", () => {
  it("counts a zoom on the floor, within rounding, as the edge", () => {
    expect(atMapEdge(0.5, 0.5)).toBe(true);
    expect(atMapEdge(0.4999, 0.5)).toBe(true);
    expect(atMapEdge(0.52, 0.5)).toBe(false);
  });

  it("knows no edge where nothing limits the view", () => {
    expect(atMapEdge(0.01, undefined)).toBe(false);
  });
});
