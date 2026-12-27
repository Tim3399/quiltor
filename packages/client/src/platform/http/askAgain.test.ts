import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlatformGateway } from "../createPlatformGateway";
import { createHttpApplicationGateway } from ".";
import { fetchOrFail } from "./request";

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const forbidden = () => answer(403, { error: { code: "auth.forbidden" } });

/** An export that runs until `end` is called, and every other path answered by `other`. */
function serve(other: () => Response) {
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

  it("is not asked again for another refusal, nor is the export itself", async () => {
    const { end, fetched, gateway } = serve(() =>
      answer(403, { error: { code: "request.forbidden" } }),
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

  it("keeps a job that is polled through the export", async () => {
    let refused = true;
    const { end, gateway } = serve(() =>
      refused
        ? forbidden()
        : answer(200, {
            ok: true,
            job: {
              id: "j1",
              status: "completed",
              result: { ok: true, message: "Fertig.", proposals: [], sources: [] },
            },
          }),
    );
    const book = gateway.documents.renderBookPdf();
    const reply = gateway.assistant.wait("j1");
    await vi.advanceTimersByTimeAsync(5000);
    refused = false;
    end();
    await book;
    await vi.advanceTimersByTimeAsync(2000);
    await expect(reply).resolves.toMatchObject({ message: "Fertig." });
  });
});
