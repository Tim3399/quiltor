import { afterEach, describe, expect, it, vi } from "vitest";
import requestFixture from "../../../../../contracts/fixtures/native-bridge/session-reopen-request.v1.json";
import successFixture from "../../../../../contracts/fixtures/native-bridge/session-reopen-success.v1.json";
import { desktopSessionGateway } from "./desktopSessionGateway";
import type { NativeBridgeV1 } from "./nativeBridgeV1";

function installBridge(invoke: ReturnType<typeof vi.fn>) {
  window.pywebview = { api: { invoke: invoke as NativeBridgeV1["invoke"] } };
}

afterEach(() => {
  delete window.pywebview;
  vi.restoreAllMocks();
});

describe("desktop session gateway (T-460)", () => {
  it("is absent outside the desktop window", () => {
    expect(desktopSessionGateway()).toBeNull();
  });

  it("asks the bridge for an open code with the registered request", async () => {
    const invoke = vi.fn().mockResolvedValue(successFixture);
    installBridge(invoke);

    await expect(desktopSessionGateway(() => requestFixture.id)?.openCode()).resolves.toBe(
      successFixture.result.code,
    );
    expect(invoke).toHaveBeenCalledWith(requestFixture);
  });

  it.each([
    [
      "the bridge refuses",
      {
        version: 1,
        id: requestFixture.id,
        ok: false,
        error: { code: "native_bridge.capability_unavailable", retryable: false },
      },
    ],
    ["the answer is for another request", { ...successFixture, id: "other" }],
    ["the answer is for another version", { ...successFixture, version: 2 }],
    ["the code is a number", { ...successFixture, result: { code: 42 } }],
    ["the code is empty", { ...successFixture, result: { code: "" } }],
    [
      "the code is longer than the contract allows",
      { ...successFixture, result: { code: "x".repeat(257) } },
    ],
    ["the answer is a failure that carries a result", { ...successFixture, ok: false }],
    ["the answer carries more than the code", { ...successFixture, result: { code: "x", y: 1 } }],
  ])("has no code when %s", async (_name, answer) => {
    installBridge(vi.fn().mockResolvedValue(answer));

    await expect(desktopSessionGateway(() => requestFixture.id)?.openCode()).resolves.toBeNull();
  });

  it("has no code when the bridge call throws", async () => {
    installBridge(vi.fn().mockRejectedValue(new Error("gone")));

    await expect(desktopSessionGateway(() => requestFixture.id)?.openCode()).resolves.toBeNull();
  });
});
