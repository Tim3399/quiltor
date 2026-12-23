import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { STATUS_POLL_MS } from "../../shared/hooks/useStatusTick";
import { useAssistantUsage } from "./useAssistantUsage";

const METERED = {
  metered: true as const,
  day: { percent: 42, resetAt: "2026-12-22T00:00:00Z" },
  month: { percent: 4, resetAt: "2027-01-04T00:00:00Z" },
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Lets the answer of a read arrive, then runs the status tick `times` times. */
async function ticks(times: number) {
  await act(() => vi.advanceTimersByTimeAsync(0));
  for (let tick = 0; tick < times; tick += 1) {
    await act(() => vi.advanceTimersByTimeAsync(STATUS_POLL_MS));
  }
}

describe("useAssistantUsage (T-584)", () => {
  it("shows nothing when the server does not meter", async () => {
    const usage = vi
      .spyOn(quiltorClient.application.assistant, "usage")
      .mockResolvedValue({ metered: false });
    const { result } = renderHook(() => useAssistantUsage(true, false));
    await waitFor(() => expect(result.current).toEqual({ metered: false }));
    expect(usage).toHaveBeenCalledTimes(1);
  });

  it("asks nothing while the drawer is closed", () => {
    const usage = vi.spyOn(quiltorClient.application.assistant, "usage");
    renderHook(() => useAssistantUsage(false, false));
    expect(usage).not.toHaveBeenCalled();
  });

  it("reads the share and again when a request ends", async () => {
    const usage = vi.spyOn(quiltorClient.application.assistant, "usage").mockResolvedValue(METERED);
    const { result, rerender } = renderHook(({ sending }) => useAssistantUsage(true, sending), {
      initialProps: { sending: false },
    });
    await waitFor(() => expect(result.current).toEqual(METERED));
    rerender({ sending: true });
    rerender({ sending: false });
    await waitFor(() => expect(usage).toHaveBeenCalledTimes(2));
  });

  it("drops an old share when a read fails", async () => {
    vi.spyOn(quiltorClient.application.assistant, "usage")
      .mockResolvedValueOnce(METERED)
      .mockRejectedValue(new Error("403"));
    const { result, rerender } = renderHook(({ sending }) => useAssistantUsage(true, sending), {
      initialProps: { sending: false },
    });
    await waitFor(() => expect(result.current).toEqual(METERED));

    rerender({ sending: true });
    rerender({ sending: false });
    await waitFor(() => expect(result.current).toBeNull());
  });

  it("re-reads with the status tick while the server meters", async () => {
    vi.useFakeTimers();
    const usage = vi.spyOn(quiltorClient.application.assistant, "usage").mockResolvedValue(METERED);
    renderHook(() => useAssistantUsage(true, false));
    await ticks(2);
    expect(usage).toHaveBeenCalledTimes(3);
  });

  it("stops polling an unmetered server, and reads again when a request ends", async () => {
    vi.useFakeTimers();
    const usage = vi
      .spyOn(quiltorClient.application.assistant, "usage")
      .mockResolvedValue({ metered: false });
    const { rerender } = renderHook(({ sending }) => useAssistantUsage(true, sending), {
      initialProps: { sending: false },
    });
    await ticks(2);
    expect(usage).toHaveBeenCalledTimes(1);
    rerender({ sending: true });
    rerender({ sending: false });
    expect(usage).toHaveBeenCalledTimes(2);
  });

  // Every such answer is a line in the server's log (F-584s6-2).
  it.each([
    ["assistant.account_blocked", "forbidden"],
    ["assistant.usage_unavailable", "unavailable"],
  ] as const)("stops polling on %s until a request ends well", async (code, category) => {
    vi.useFakeTimers();
    const usage = vi
      .spyOn(quiltorClient.application.assistant, "usage")
      .mockRejectedValue(new ApplicationGatewayError("Refused", code, { category }));
    const { result, rerender } = renderHook(({ sending }) => useAssistantUsage(true, sending), {
      initialProps: { sending: false },
    });
    await ticks(40);
    expect(usage).toHaveBeenCalledTimes(1);

    usage.mockResolvedValue(METERED);
    rerender({ sending: true });
    rerender({ sending: false });
    await ticks(2);
    expect(result.current).toEqual(METERED);
    expect(usage).toHaveBeenCalledTimes(4);
  });

  it("keeps polling while the server is out of reach", async () => {
    vi.useFakeTimers();
    const usage = vi
      .spyOn(quiltorClient.application.assistant, "usage")
      .mockRejectedValue(new TypeError("Failed to fetch"));
    renderHook(() => useAssistantUsage(true, false));
    await ticks(2);
    expect(usage).toHaveBeenCalledTimes(3);
  });

  it.each(["unauthorized", "not_found"] as const)(
    "ends reading for good on %s",
    async (category) => {
      vi.useFakeTimers();
      const usage = vi
        .spyOn(quiltorClient.application.assistant, "usage")
        .mockRejectedValue(new ApplicationGatewayError("Refused", "refused", { category }));
      const { rerender } = renderHook(({ sending }) => useAssistantUsage(true, sending), {
        initialProps: { sending: false },
      });
      await ticks(2);
      rerender({ sending: true });
      rerender({ sending: false });
      await ticks(1);
      expect(usage).toHaveBeenCalledTimes(1);
    },
  );
});
