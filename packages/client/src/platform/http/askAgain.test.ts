import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlatformGateway } from "../createPlatformGateway";
import { createHttpApplicationGateway } from ".";
import { limitWaiting, whileExporting } from "../exportClock";
import { fetchOrFail } from "./request";

type Gateway = ReturnType<typeof createHttpApplicationGateway>;

const completed = {
  id: "j1",
  status: "completed",
  result: { ok: true, message: "Fertig.", proposals: [], sources: [] },
};

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const forbidden = () => answer(403, { error: { code: "auth.render_session" } });

/** An export that runs until `end` is called, and every other path answered by `other`. */
function serve(other: () => Response | Promise<Response>) {
  let end = () => {};
  const exported = new Promise<Response>((resolve) => {
    end = () => resolve(new Response("%PDF", { status: 200 }));
  });
  const fetched = vi.fn((input: RequestInfo | URL) =>
    String(input) === "/api/book.pdf" ? exported : Promise.resolve(other()),
  );
  vi.stubGlobal("fetch", fetched);
  const gateway = createHttpApplicationGateway(createPlatformGateway());
  return { end: () => end(), fetched, gateway };
}

describe("a call refused while this window makes a PDF", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("saves what was written once an export of 80 s has ended, though a save waits 60 s", async () => {
    let refused = true;
    const { end, gateway } = serve(() =>
      refused ? forbidden() : answer(200, { ok: true, zeit: "12:00:00", revision: 1 }),
    );
    const book = gateway.documents.renderBookPdf();
    const saved = gateway.manuscript.save({ chapters: [] });
    saved.catch(() => {});
    await vi.advanceTimersByTimeAsync(80_000);
    refused = false;
    end();
    await book;
    await vi.advanceTimersByTimeAsync(2000);
    await expect(saved).resolves.toMatchObject({ revision: 1 });
  });

  it("is asked once more when the refusal arrives just after the export's own answer", async () => {
    let refuse = () => {};
    const held = new Promise<Response>((resolve) => {
      refuse = () => resolve(forbidden());
    });
    let calls = 0;
    const { end, gateway } = serve(() => {
      calls += 1;
      return calls === 1 ? held : answer(200, { ok: true });
    });
    const book = gateway.documents.renderBookPdf();
    const other = fetchOrFail("/api/state");
    end();
    await book;
    refuse();
    await vi.advanceTimersByTimeAsync(1000);
    expect((await other).status).toBe(200);
  });

  it.each([
    ["relayNext", (g: Gateway) => g.assistant.relayNext("j1", "run-1"), "idle"],
    ["relayResume", (g: Gateway) => g.assistant.relayResume("j1", "run-1"), "ok"],
    [
      "relayAnswer",
      (g: Gateway) => g.assistant.relayAnswer({ job: "j1", runner: "run-1" } as never),
      "ok",
    ],
  ] as const)("asks %s again too", async (_name, call, kind) => {
    let refused = true;
    const engine = { kind: "cloud", grammar: false, provider: "openai" };
    const { end, gateway } = serve(() =>
      refused ? forbidden() : answer(200, { ok: true, engine }),
    );
    const book = gateway.documents.renderBookPdf();
    const result = call(gateway);
    await vi.advanceTimersByTimeAsync(3000);
    refused = false;
    end();
    await book;
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toMatchObject({ kind });
  });

  it("asks a sync again that the print page's session refused", async () => {
    let refused = true;
    const { end, gateway } = serve(() => (refused ? forbidden() : answer(200, { ok: true })));
    const book = gateway.documents.renderBookPdf();
    const sync = fetchOrFail("/api/sync", { method: "POST" });
    await vi.advanceTimersByTimeAsync(3000);
    refused = false;
    end();
    await book;
    await vi.advanceTimersByTimeAsync(1000);
    expect((await sync).status).toBe(200);
  });

  it("is asked again until the export has its answer", async () => {
    let refused = true;
    const { end, fetched, gateway } = serve(() =>
      refused ? forbidden() : answer(200, { ok: true }),
    );
    const book = gateway.documents.renderBookPdf();
    const other = fetchOrFail("/api/state", { method: "PUT" });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fetched.mock.calls.length).toBeGreaterThan(80);
    refused = false;
    end();
    await book;
    await vi.advanceTimersByTimeAsync(1000);
    expect((await other).status).toBe(200);
  });

  it("is the answer once the export has its own and the server still forbids", async () => {
    const { end, gateway } = serve(forbidden);
    const book = gateway.documents.renderBookPdf();
    const other = fetchOrFail("/api/state");
    await vi.advanceTimersByTimeAsync(3000);
    end();
    await book;
    await vi.advanceTimersByTimeAsync(1000);
    expect((await other).status).toBe(403);
  });

  it("is an answer like any other without an export", async () => {
    const { fetched } = serve(forbidden);
    expect((await fetchOrFail("/api/state")).status).toBe(403);
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it("is not asked again for another refusal, such as one a backup server passed on", async () => {
    const { end, fetched, gateway } = serve(() =>
      answer(403, { error: { code: "auth.forbidden" } }),
    );
    const book = gateway.documents.renderBookPdf();
    expect((await fetchOrFail("/api/state")).status).toBe(403);
    expect(fetched).toHaveBeenCalledTimes(2);
    end();
    await book;
  });

  it("gives up when the caller does", async () => {
    const { end, gateway } = serve(forbidden);
    const book = gateway.documents.renderBookPdf();
    const controller = new AbortController();
    const other = fetchOrFail("/api/state", { signal: controller.signal });
    const failed = expect(other).rejects.toThrow("aborted");
    await vi.advanceTimersByTimeAsync(3000);
    controller.abort();
    await failed;
    end();
    await book;
  });

  it("never calls a job unreachable that is polled through an export of 30 s", async () => {
    let refused = true;
    const { end, gateway } = serve(() =>
      refused ? forbidden() : answer(200, { ok: true, job: completed }),
    );
    const waits: unknown[] = [];
    const book = gateway.documents.renderBookPdf();
    const reply = gateway.assistant.wait("j1", undefined, (wait) => waits.push(wait));
    await vi.advanceTimersByTimeAsync(30_000);
    refused = false;
    end();
    await book;
    await vi.advanceTimersByTimeAsync(2000);
    await expect(reply).resolves.toMatchObject({ message: "Fertig." });
    expect(waits).not.toContain("unreachable");
  });
});

describe("a limit on the time waited for the server", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("that runs when an export begins goes on with the rest once it has ended", async () => {
    const expire = vi.fn();
    const stop = limitWaiting(60_000, expire);
    await vi.advanceTimersByTimeAsync(40_000);
    let end = () => {};
    const exported = whileExporting(() => new Promise<void>((resolve) => (end = resolve)));
    await vi.advanceTimersByTimeAsync(30_000);
    end();
    await exported;
    await vi.advanceTimersByTimeAsync(19_999);
    expect(expire).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(expire).toHaveBeenCalled();
    stop();
  });
});
