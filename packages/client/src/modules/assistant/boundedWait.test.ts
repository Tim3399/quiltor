import { afterEach, expect, it, vi } from "vitest";
import { untilAborted, within } from "./boundedWait";

afterEach(() => vi.useRealTimers());

const going = () => new AbortController().signal;

it("starts the work in the caller's own step (T-576-F8)", () => {
  const work = vi.fn(async () => {});
  void within(work, 1_000, undefined, going());
  expect(work).toHaveBeenCalledTimes(1);
  void untilAborted(work, going());
  expect(work).toHaveBeenCalledTimes(2);
});

it("rejects when the work throws at once, and leaves no timer behind", async () => {
  vi.useFakeTimers();
  const failure = new Error("no connection");
  const work = () => {
    throw failure;
  };
  await expect(within(work, 1_000, undefined, going())).rejects.toBe(failure);
  await expect(untilAborted(work, going())).rejects.toBe(failure);
  expect(vi.getTimerCount()).toBe(0);
});
