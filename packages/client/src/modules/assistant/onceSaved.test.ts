import { afterEach, expect, it, vi } from "vitest";
import { onceSaved, SAVE_LIMIT_MS, SaveStuck } from "./onceSaved";

afterEach(() => vi.useRealTimers());

it("saves nothing for a request that was cancelled before", async () => {
  const save = vi.fn(async () => {});
  const reason = new Error("cancelled");
  await expect(onceSaved(save, AbortSignal.abort(reason))).rejects.toBe(reason);
  expect(save).not.toHaveBeenCalled();
});

it("leaves no timer behind when the save throws at once", async () => {
  vi.useFakeTimers();
  const failure = new Error("no connection");
  const save = () => {
    throw failure;
  };
  await expect(onceSaved(save, new AbortController().signal)).rejects.toBe(failure);
  expect(vi.getTimerCount()).toBe(0);
});

it("gives up a save that never returns, at its limit", async () => {
  vi.useFakeTimers();
  const ended = vi.fn();
  onceSaved(() => new Promise(() => {}), new AbortController().signal).catch(ended);
  await vi.advanceTimersByTimeAsync(SAVE_LIMIT_MS - 1);
  expect(ended).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(ended).toHaveBeenCalledWith(expect.any(SaveStuck));
});
