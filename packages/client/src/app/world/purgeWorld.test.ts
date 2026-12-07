import { describe, expect, it, vi } from "vitest";
import { purgeWorldAndDrafts } from "./purgeWorld";

describe("purgeWorldAndDrafts", () => {
  it("passes the trash entry on and forgets the drafts after the purge", async () => {
    const order: string[] = [];
    const purge = vi.fn(async () => {
      order.push("purge");
      return true;
    });
    const forget = vi.fn(() => order.push("forget"));

    await expect(
      purgeWorldAndDrafts(purge, forget, "w-hafen", "2026-08-24T12:00:00.000Z"),
    ).resolves.toBe(true);

    expect(purge).toHaveBeenCalledWith("w-hafen", "2026-08-24T12:00:00.000Z");
    expect(forget).toHaveBeenCalledWith("w-hafen");
    expect(order).toEqual(["purge", "forget"]);
  });

  it("keeps the drafts when the purge fails", async () => {
    const forget = vi.fn();
    await expect(
      purgeWorldAndDrafts(() => Promise.reject(new Error("blocked")), forget, "w-hafen"),
    ).rejects.toThrow("blocked");
    expect(forget).not.toHaveBeenCalled();
  });
});
