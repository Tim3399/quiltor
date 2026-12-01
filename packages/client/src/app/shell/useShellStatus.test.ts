import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NetworkFailure, quiltorClient } from "../../platform";
import { logoutDestination, useShellStatus } from "./useShellStatus";

afterEach(() => vi.restoreAllMocks());

describe("logout destination", () => {
  it("uses the validated provider URL and otherwise falls back to the local login", () => {
    expect(logoutDestination({ logoutUrl: "https://identity.example.test/logout" })).toBe(
      "https://identity.example.test/logout",
    );
    expect(logoutDestination({})).toBe("/login?ui_locales=de");
    quiltorClient.platform.preferences.set("quiltor-interface-language", "en");
    expect(logoutDestination({})).toBe("/login?ui_locales=en");
    localStorage.clear();
  });
});

describe("ending the session", () => {
  const lost = () => new NetworkFailure("allgemein", new TypeError("Failed to fetch"));

  function logoutWith(logout: typeof quiltorClient.application.identity.logout) {
    const { identity, metadata } = quiltorClient.application;
    vi.spyOn(identity, "current").mockRejectedValue(lost());
    vi.spyOn(metadata, "version").mockRejectedValue(lost());
    const spy = vi.spyOn(identity, "logout").mockImplementation(logout);
    return { spy, ...renderHook(() => useShellStatus()) };
  }

  it("asks once more when the answer may only have been lost", async () => {
    const answers = [Promise.reject(lost()), Promise.resolve({ logoutUrl: "https://id.test/" })];
    const { result, spy } = logoutWith(() => answers.shift() as Promise<{ logoutUrl?: string }>);
    await expect(result.current.logout()).resolves.toEqual({ logoutUrl: "https://id.test/" });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("rejects without a connection, and at once when the server refused", async () => {
    const offline = logoutWith(() => Promise.reject(lost()));
    await expect(offline.result.current.logout()).rejects.toBeInstanceOf(NetworkFailure);
    expect(offline.spy).toHaveBeenCalledTimes(2);
    offline.spy.mockClear();
    const refused = logoutWith(() => Promise.reject(new Error("refused")));
    await expect(refused.result.current.logout()).rejects.toThrow("refused");
    expect(refused.spy).toHaveBeenCalledTimes(1);
  });
});

describe("shell account", () => {
  function shellWith(current: () => Promise<unknown>) {
    vi.spyOn(quiltorClient.application.identity, "current").mockImplementation(
      current as typeof quiltorClient.application.identity.current,
    );
    vi.spyOn(quiltorClient.application.metadata, "version").mockResolvedValue({
      version: "3.26.0",
    } as Awaited<ReturnType<typeof quiltorClient.application.metadata.version>>);
    return renderHook(() => useShellStatus());
  }

  // The account keys the drafts a refused save keeps (T-58 P7b); signing out is a
  // capability of its own now (T-102), so the account must not follow it (F-102-3).
  it("keeps the signed-in user of a shared server, whatever else whoami says", async () => {
    const { result } = shellWith(() =>
      Promise.resolve({ ok: true, sub: "alice", multiUser: true, syncAvailable: false }),
    );
    await waitFor(() => expect(result.current.account?.sub).toBe("alice"));
  });

  it("has no account where there is only one user or whoami fails", async () => {
    const local = shellWith(() => Promise.resolve({ ok: true, sub: "local", multiUser: false }));
    await waitFor(() => expect(local.result.current.version).toBe("3.26.0"));
    expect(local.result.current.account).toBeNull();
    const failing = shellWith(() => Promise.reject(new Error("offline")));
    await waitFor(() => expect(failing.result.current.version).toBe("3.26.0"));
    expect(failing.result.current.account).toBeNull();
  });
});
