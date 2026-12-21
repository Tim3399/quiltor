import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { quiltorClient } from "../../platform";
import { useAssistantUsage } from "./useAssistantUsage";

const METERED = {
  metered: true as const,
  day: { percent: 42, resetAt: "2026-12-22T00:00:00Z" },
  month: { percent: 4, resetAt: "2027-01-04T00:00:00Z" },
};

afterEach(() => vi.restoreAllMocks());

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
});
