import { afterEach, describe, expect, it, vi } from "vitest";
import requestFixture from "../../../../../contracts/fixtures/native-bridge/session-reopen-request.v1.json";
import successFixture from "../../../../../contracts/fixtures/native-bridge/session-reopen-success.v1.json";
import { desktopSessionGateway } from "./desktopSessionGateway";
import type { NativeBridgeV1 } from "./nativeBridgeV1";

function installBridge(invoke: ReturnType<typeof vi.fn>) {
  window.pywebview = { api: { invoke: invoke as NativeBridgeV1["invoke"] } };
}

const ok = () => Promise.resolve(new Response("", { status: 200 }));

afterEach(() => {
  delete window.pywebview;
  vi.restoreAllMocks();
});

describe("desktop session gateway (T-460)", () => {
  it("is absent outside the desktop window", () => {
    expect(desktopSessionGateway()).toBeNull();
  });

  it("asks the bridge for an open code and spends it on the window's own origin", async () => {
    const invoke = vi.fn().mockResolvedValue(successFixture);
    installBridge(invoke);
    const request = vi.fn().mockImplementation(ok);

    await expect(desktopSessionGateway(() => requestFixture.id, request)?.reopen()).resolves.toBe(
      true,
    );

    expect(invoke).toHaveBeenCalledWith(requestFixture);
    expect(request).toHaveBeenCalledWith(
      `/?code=${successFixture.result.code}`,
      expect.objectContaining({ credentials: "same-origin" }),
    );
  });

  it("says no, and spends nothing, when the bridge refuses", async () => {
    installBridge(
      vi.fn().mockResolvedValue({
        version: 1,
        id: requestFixture.id,
        ok: false,
        error: { code: "native_bridge.capability_unavailable", retryable: false },
      }),
    );
    const request = vi.fn().mockImplementation(ok);

    await expect(desktopSessionGateway(() => requestFixture.id, request)?.reopen()).resolves.toBe(
      false,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["the server refuses the code", () => Promise.resolve(new Response("", { status: 401 }))],
    ["the request fails", () => Promise.reject(new Error("offline"))],
  ])("says no when %s", async (_name, answer) => {
    installBridge(vi.fn().mockResolvedValue(successFixture));

    await expect(
      desktopSessionGateway(() => requestFixture.id, vi.fn().mockImplementation(answer))?.reopen(),
    ).resolves.toBe(false);
  });
});
