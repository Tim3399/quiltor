import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import transport from "../../../../../contracts/fixtures/native-bridge/transport.v1.json";
import { installPort, nextGreeting, tellPage, type Written } from "../testing/desktopHost";
import { desktopPort } from "./desktopPort";
import {
  browserOpenRequest,
  fileSaveRequest,
  type NativeBridgeV1,
  sessionReopenRequest,
} from "./nativeBridgeV1";

let written: Written[] = [];
let kept: Record<string, unknown> = {};

/** Sends a request and says how it ended: its answer, "failed", or undefined while it waits. */
function ask(request: Parameters<NativeBridgeV1["invoke"]>[0]) {
  const seen: { end?: unknown } = {};
  void desktopPort()
    ?.invoke(request)
    .then(
      (answer) => {
        seen.end = answer;
      },
      () => {
        seen.end = "failed";
      },
    );
  return seen;
}

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const accept = (id: string) => tellPage({ kind: "accepted", id });
const answer = (id: string, value: unknown) => tellPage({ kind: "answer", id, answer: value });

beforeEach(() => {
  vi.useFakeTimers();
  written = [];
  kept = installPort((one) => written.push(one));
  tellPage({ kind: "greeting", greeting: nextGreeting() });
});

afterEach(() => {
  delete window.pywebview;
  vi.useRealTimers();
});

describe("the page's end of the desktop port (T-277)", () => {
  it("is absent in a browser", () => {
    delete window.pywebview;
    expect(desktopPort()).toBeNull();
  });

  it("writes the request as the contract says and reads each of its messages", async () => {
    const { payload } = transport.request.request;
    const request = () => fileSaveRequest("file-save-7", payload.name, payload.content);
    const { greeting, accepted, refused } = transport.messages;
    const fresh = nextGreeting();
    tellPage({ ...greeting, greeting: fresh });
    const seen = ask(request());
    expect(written).toEqual([{ ...transport.request, key: fresh.key }]);
    const newer = nextGreeting();
    tellPage({ ...refused, greeting: newer });
    expect(written[1]).toEqual({ ...transport.request, key: newer.key });
    tellPage(accepted);
    tellPage(transport.messages.answer);
    await wait(0);
    expect(seen.end).toEqual(transport.messages.answer.answer);
  });

  it("keeps neither the file nor the key where the page can be read", () => {
    ask(fileSaveRequest("a", "a.md", "QQ=="));
    const { key } = written[0] as Written;
    expect(kept).toEqual({ quiltorRequest: null });
    expect(JSON.stringify({ ...localStorage, ...sessionStorage, at: location.href })).not.toContain(
      key,
    );
    expect(Object.values(window).some((value: unknown) => value === key)).toBe(false);
  });

  it("takes a greeting only if it is newer than the last one", () => {
    const older = nextGreeting();
    const newer = nextGreeting();
    tellPage({ kind: "greeting", greeting: newer });
    tellPage({ kind: "greeting", greeting: older });
    ask(sessionReopenRequest("b"));
    expect(written[0]?.key).toBe(newer.key);
  });

  it("sends a refused request once more, and takes a second refusal as the answer", async () => {
    const seen = ask(sessionReopenRequest("c"));
    tellPage({ kind: "refused", id: "c", answer: "first", greeting: nextGreeting() });
    expect(written).toHaveLength(2);
    tellPage({ kind: "refused", id: "c", answer: "second", greeting: nextGreeting() });
    await wait(0);
    expect(written).toHaveLength(2);
    expect(seen.end).toBe("second");
  });

  it.each([
    ["a small file", fileSaveRequest("d", "a.md", "QQ=="), 11_000],
    ["a file of 25 MB", fileSaveRequest("d", "a.md", "A".repeat(33_333_336)), 13_000],
    ["a new sign-in", sessionReopenRequest("d"), 10_000],
    ["an address", browserOpenRequest("d", "https://example.org/"), 10_000],
  ])("gives up on a host that never takes %s", async (_, request, limit) => {
    const seen = ask(request);
    await wait(limit - 1);
    expect(seen.end).toBeUndefined();
    await wait(1);
    expect(seen.end).toBe("failed");
  });

  it("gives up on a second try that is lost, by the limit of the first", async () => {
    const seen = ask(sessionReopenRequest("l"));
    await wait(4_000);
    tellPage({ kind: "refused", id: "l", answer: "first", greeting: nextGreeting() });
    expect(written).toHaveLength(2);
    await wait(5_999);
    expect(seen.end).toBeUndefined();
    await wait(1);
    expect(seen.end).toBe("failed");
  });

  it("takes a message only while its request waits, so the host opens no address late", async () => {
    ask(browserOpenRequest("m", "https://example.org/"));
    expect(accept("unknown")).toBe(false);
    expect(accept("m")).toBe(true);
    ask(browserOpenRequest("n", "https://example.org/"));
    await wait(10_000);
    expect(accept("n")).toBe(false);
  });

  it("waits for the save dialog as long as it is open", async () => {
    const seen = ask(fileSaveRequest("e", "a.md", "QQ=="));
    accept("e");
    await wait(60 * 60_000);
    expect(seen.end).toBeUndefined();
    answer("e", "saved");
    await wait(0);
    expect(seen.end).toBe("saved");
  });

  it("counts a new sign-in's ten seconds from the request", async () => {
    const seen = ask(sessionReopenRequest("f"));
    await wait(9_000);
    accept("f");
    await wait(1_000);
    expect(seen.end).toBe("failed");
  });

  it("does not call an accepted address a failure, which would open it twice", async () => {
    const seen = ask(browserOpenRequest("g", "https://example.org/"));
    await wait(9_000);
    accept("g");
    await wait(9_999);
    expect(seen.end).toBeUndefined();
    await wait(1);
    expect(seen.end).toMatchObject({ id: "g", ok: false, error: { retryable: false } });
  });

  it("takes an answer that comes before its accepted, or without it", async () => {
    const seen = ask(browserOpenRequest("h", "https://example.org/"));
    answer("h", "opened");
    accept("h");
    await wait(0);
    expect(seen.end).toBe("opened");
    await wait(60_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops what nobody waits for: a late answer, an unknown ID, no message at all", async () => {
    const late = ask(sessionReopenRequest("i"));
    await wait(10_000);
    const other = ask(fileSaveRequest("j", "a.md", "QQ=="));
    answer("i", "late");
    answer("unknown", "x");
    tellPage(null);
    tellPage([]);
    window.dispatchEvent(new CustomEvent("quiltor:native", { detail: "{" }));
    await wait(0);
    expect([late.end, other.end]).toEqual(["failed", undefined]);
  });

  it("fails at once when the bridge is gone", async () => {
    const port = desktopPort();
    delete window.pywebview;
    await expect(port?.invoke(sessionReopenRequest("k"))).rejects.toThrow();
  });
});
