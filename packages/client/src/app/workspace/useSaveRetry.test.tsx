import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationGatewayError, NetworkFailure } from "../../platform";
import { isRetryableFailure, type RetryableSave, useSaveRetry } from "./useSaveRetry";

// T-427, plan 2.7: a save that failed for want of a server is tried again on its own.

const lost = () => new NetworkFailure("Text", new TypeError("Failed to fetch"));
const answered = (status: number, category: ApplicationGatewayError["category"], code = "x") =>
  new ApplicationGatewayError("Text", code, { category, status });

let visible: DocumentVisibilityState;
beforeEach(() => {
  vi.useFakeTimers();
  visible = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a failure tried again", () => {
  it.each([
    ["a lost connection", lost(), true],
    ["a gateway without a server", answered(502, "unavailable"), true],
    ["a server that is not there", answered(503, "unavailable"), true],
    ["a gateway that waited too long", answered(504, "unavailable"), true],
    ["an error of the server itself", answered(500, "unavailable"), false],
    ["a full disk", answered(507, "unavailable"), false],
    ["an ended session", answered(401, "unauthorized", "auth.unauthenticated"), false],
    ["a conflict", answered(409, "conflict", "document.revision_conflict"), false],
    ["an account over its limit", answered(403, "forbidden", "world.quota"), false],
    ["a refused document", answered(400, "invalid_request"), false],
    ["a failure without a status", new ApplicationGatewayError("Text", "unavailable"), false],
    ["a mistake of our own", new TypeError("x"), false],
  ])("is %s: %s", (_name, reason, retried) => {
    expect(isRetryableFailure(reason)).toBe(retried);
  });
});

function setup(initial: Partial<RetryableSave> = {}, may = () => true) {
  const retry = vi.fn();
  const save = (over: Partial<RetryableSave> = {}): RetryableSave => ({
    phase: "error",
    failure: lost(),
    retry,
    ...initial,
    ...over,
  });
  const mayRetry = vi.fn(may);
  const hook = renderHook(
    ({ manuscript }: { manuscript: RetryableSave }) => useSaveRetry({ manuscript }, mayRetry),
    { initialProps: { manuscript: save() } },
  );
  /** Retry failed again: a new failure, as the autosave reports it. */
  const failAgain = () => hook.rerender({ manuscript: save({ failure: lost() }) });
  return { ...hook, retry, mayRetry, save, failAgain };
}
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("the retry", () => {
  it("waits 5, 15, 30 and then 60 s, each after the last failure", async () => {
    const { retry, failAgain } = setup();
    for (const ms of [5_000, 15_000, 30_000, 60_000, 60_000]) {
      await wait(ms - 1);
      expect(retry).not.toHaveBeenCalled();
      await wait(1);
      expect(retry).toHaveBeenCalledOnce();
      retry.mockClear();
      failAgain();
    }
  });

  it("goes at once when the browser is online again or the page is shown", async () => {
    const { retry } = setup();
    act(() => void window.dispatchEvent(new Event("online")));
    expect(retry).toHaveBeenCalledOnce();
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(retry).toHaveBeenCalledTimes(2);
  });

  it("does not go while the page is hidden, and goes on waiting", async () => {
    const { retry } = setup();
    visible = "hidden";
    await wait(5_000);
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    act(() => void window.dispatchEvent(new Event("online")));
    expect(retry).not.toHaveBeenCalled();
    visible = "visible";
    await wait(15_000);
    expect(retry).toHaveBeenCalledOnce();
  });

  it("goes on waiting where the family may not be tried yet", async () => {
    let may = false;
    const { retry } = setup({}, () => may);
    await wait(20_000);
    expect(retry).not.toHaveBeenCalled();
    may = true;
    await wait(29_999);
    expect(retry).not.toHaveBeenCalled();
    await wait(1);
    expect(retry).toHaveBeenCalledOnce();
  });

  it("does not go where the family may not be tried", async () => {
    const { retry, mayRetry } = setup({}, () => false);
    await wait(5_000);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(mayRetry).toHaveBeenCalledWith("manuscript");
    expect(retry).not.toHaveBeenCalled();
  });

  it.each([
    ["for a refusal", { failure: answered(409, "conflict") }],
    ["for a failure of 500", { failure: answered(500, "unavailable") }],
    ["while it is being saved anyway", { phase: "saving" }],
    ["when everything is saved", { phase: "saved", failure: null }],
  ])("is not tried %s", async (_name, over) => {
    const { retry } = setup(over);
    await wait(200_000);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(retry).not.toHaveBeenCalled();
  });

  it("begins with 5 s again once the author typed", async () => {
    const { retry, rerender, save } = setup();
    await wait(5_000);
    rerender({ manuscript: save({ failure: lost() }) });
    await wait(15_000);
    expect(retry).toHaveBeenCalledTimes(2);
    rerender({ manuscript: save({ phase: "dirty", failure: null }) });
    rerender({ manuscript: save({ failure: lost() }) });
    retry.mockClear();
    await wait(5_000);
    expect(retry).toHaveBeenCalledOnce();
  });

  it("stops with the page", async () => {
    const { retry, unmount } = setup();
    unmount();
    await wait(200_000);
    window.dispatchEvent(new Event("online"));
    expect(retry).not.toHaveBeenCalled();
  });
});
