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

/** What useCapabilities says of a server with or without accounts, or before it answered. */
const server = (multiUser: boolean | null, refresh = vi.fn()) => ({
  instance: { multiUser: multiUser ?? false, signOut: false, deviceSync: true },
  known: multiUser !== null,
  refresh,
});

describe("ending the session", () => {
  const lost = () => new NetworkFailure("allgemein", new TypeError("Failed to fetch"));

  function logoutWith(logout: typeof quiltorClient.application.identity.logout) {
    const { identity, metadata } = quiltorClient.application;
    vi.spyOn(identity, "current").mockRejectedValue(lost());
    vi.spyOn(metadata, "version").mockRejectedValue(lost());
    const spy = vi.spyOn(identity, "logout").mockImplementation(logout);
    return { spy, ...renderHook(() => useShellStatus(server(true))) };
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

function answering(...answers: (() => Promise<unknown>)[]) {
  const current = vi.spyOn(quiltorClient.application.identity, "current");
  for (const answer of answers) current.mockImplementationOnce(answer as never);
  vi.spyOn(quiltorClient.application.metadata, "version").mockResolvedValue({
    version: "3.26.3",
  } as never);
  return current;
}
const ada = () => Promise.resolve({ ok: true, sub: "ada" });
const local = () => Promise.resolve({ ok: true, sub: "quiltor-internal:local-owner" });
const offline = () => Promise.reject(new Error("offline"));

describe("shell account", () => {
  // The account keys the drafts a refused save keeps (T-58 P7b); signing out is a
  // capability of its own now (T-102), so the account must not follow it (F-102-3).
  it("keeps the signed-in user of a shared server, whether signing out is offered or not", async () => {
    answering(ada);
    const { result } = renderHook(() => useShellStatus(server(true)));
    await waitFor(() => expect(result.current.account?.sub).toBe("ada"));
  });

  it.each([
    ["there is only one user", ada, false],
    ["the server has not said it and whoami names the local person", local, null],
    ["whoami fails", offline, true],
  ])("has no account where %s", async (_name, answer, multiUser) => {
    answering(answer);
    const { result } = renderHook(() => useShellStatus(server(multiUser)));
    await waitFor(() => expect(result.current.version).toBe("3.26.3"));
    expect(result.current.account).toBeNull();
  });
});

describe("while the server has not said whether there are accounts", () => {
  it("names who is signed in, so signing out can be offered, and holds nothing for them", async () => {
    answering(ada);
    const { result } = renderHook(() => useShellStatus(server(null)));
    await waitFor(() => expect(result.current.account?.sub).toBe("ada"));
    expect(result.current.holder).toBeNull();
  });
});

describe("whose work this page holds (T-427)", () => {
  it.each([
    ["an account's", ada, true, { kind: "user", sub: "ada" }],
    ["the one person's of a local server", local, false, { kind: "local" }],
    ["unknown without a session", () => Promise.resolve({ ok: false }), true, null],
    ["unknown without an answer", offline, true, null],
    ["unknown without an answer from a local server", offline, false, null],
    ["unknown while the server has not said whether there are accounts", ada, null, null],
  ])("is %s", async (_name, answer, multiUser, holder) => {
    answering(answer);
    const { result } = renderHook(() => useShellStatus(server(multiUser)));
    await waitFor(() => expect(result.current.version).toBe("3.26.3"));
    expect(result.current.holder).toEqual(holder);
  });

  it("is known once the capabilities arrive after whoami, without asking again (T-188)", async () => {
    const current = answering(ada);
    const { result, rerender } = renderHook(({ says }) => useShellStatus(says), {
      initialProps: { says: server(null) },
    });
    await waitFor(() => expect(result.current.version).toBe("3.26.3"));
    rerender({ says: server(true) });
    expect(result.current.holder).toEqual({ kind: "user", sub: "ada" });
    expect(current).toHaveBeenCalledTimes(1);
  });

  it("is asked for again after a save and once there is a connection, until it is known (F-427-3)", async () => {
    const current = answering(offline, offline, ada);
    const { result } = renderHook(() => useShellStatus(server(true)));
    await waitFor(() => expect(result.current.version).toBe("3.26.3"));
    result.current.askAgain();
    await waitFor(() => expect(current).toHaveBeenCalledTimes(2));
    await new Promise((done) => setTimeout(done, 10));
    expect(result.current.holder).toBeNull();
    window.dispatchEvent(new Event("online"));
    await waitFor(() => expect(result.current.holder).toEqual({ kind: "user", sub: "ada" }));
    result.current.askAgain();
    window.dispatchEvent(new Event("online"));
    expect(current).toHaveBeenCalledTimes(3);
  });

  it("asks for the capabilities too while they are what is missing (T-188)", async () => {
    answering(ada, ada, ada);
    const refresh = vi.fn();
    const { result } = renderHook(() => useShellStatus(server(null, refresh)));
    await waitFor(() => expect(result.current.version).toBe("3.26.3"));
    result.current.askAgain();
    expect(refresh).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("online"));
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe("an own key belongs to the account (T-264-F1)", () => {
  it("is found by its account alone, in the tab and on the device", async () => {
    const { secrets } = quiltorClient.platform;
    const signIn = async (sub: string) => {
      answering(() => Promise.resolve({ ok: true, sub }));
      const page = renderHook(() => useShellStatus(server(true)));
      await waitFor(() => expect(page.result.current.holder).toEqual({ kind: "user", sub }));
      return page;
    };
    const first = await signIn("ada");
    secrets.set("for-the-tab", "a", { remember: false });
    secrets.set("for-the-device", "b", { remember: true });
    first.unmount();

    const second = await signIn("bela");
    expect([secrets.get("for-the-tab"), secrets.get("for-the-device")]).toEqual([null, null]);
    second.unmount();

    await signIn("ada");
    expect([secrets.get("for-the-tab"), secrets.get("for-the-device")]).toEqual(["a", "b"]);
    secrets.setHolder(null);
    localStorage.clear();
    sessionStorage.clear();
  });
});
