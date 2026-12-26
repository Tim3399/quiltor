import { vi } from "vitest";

/** The data a drag carries, for jsdom, which has no DataTransfer. */
export function createDataTransfer() {
  const values = new Map<string, string>();
  return {
    dropEffect: "none",
    effectAllowed: "uninitialized",
    getData: vi.fn((type: string) => values.get(type) ?? ""),
    setData: vi.fn((type: string, value: string) => values.set(type, value)),
  } as unknown as DataTransfer;
}
