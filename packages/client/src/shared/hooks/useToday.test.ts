import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lookAtToday, useToday } from "./useToday";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 2, 28, 23, 30));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("changes to the new day on an idle page, day after day", () => {
  const { result } = renderHook(() => useToday());
  expect(result.current).toBe("2026-03-28");
  act(() => vi.advanceTimersByTime(29 * 60_000));
  expect(result.current).toBe("2026-03-28");
  act(() => vi.advanceTimersByTime(60_000));
  expect(result.current).toBe("2026-03-29");
  // The day the clocks change in Europe.
  act(() => vi.advanceTimersByTime(25 * 3_600_000));
  expect(result.current).toBe("2026-03-30");
});

it("looks again when the page is shown, for a computer that slept", () => {
  const { result } = renderHook(() => useToday());
  vi.setSystemTime(new Date(2026, 2, 30, 8, 0));
  expect(result.current).toBe("2026-03-28");
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(result.current).toBe("2026-03-30");
});

it("shows the day a word is counted into, for a computer that slept", () => {
  const { result } = renderHook(() => useToday());
  vi.setSystemTime(new Date(2026, 2, 30, 8, 0));
  let day = "";
  act(() => {
    day = lookAtToday();
  });
  expect(day).toBe("2026-03-30");
  expect(result.current).toBe(day);
});

it("leaves no timer behind", () => {
  renderHook(() => useToday()).unmount();
  expect(vi.getTimerCount()).toBe(0);
});
