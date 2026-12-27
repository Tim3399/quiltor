import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cancelledFixture from "../../../../../contracts/fixtures/application-api/assistant-job/cancelled.v1.json";
import failedEngineFixture from "../../../../../contracts/fixtures/application-api/assistant-job/failed-engine.v1.json";
import failedExtractionFixture from "../../../../../contracts/fixtures/application-api/assistant-job/failed-extraction.v1.json";
import failedQuotaFixture from "../../../../../contracts/fixtures/application-api/assistant-job/failed-quota.v1.json";
import partialFixture from "../../../../../contracts/fixtures/application-api/assistant-job/partial.v1.json";
import queuedFixture from "../../../../../contracts/fixtures/application-api/assistant-job/queued.v1.json";
import chatRequestFixture from "../../../../../contracts/fixtures/application-api/assistant-job-request/chat.v1.json";
import extractionRequestFixture from "../../../../../contracts/fixtures/application-api/assistant-job-request/extraction.v1.json";
import type {
  AssistantEngineWire,
  AssistantHistoryMessage,
  AssistantReply,
} from "../../modules/assistant";
import { response } from "../../test/response";
import { type ApplicationGateway, type AssistantJobWait, NetworkFailure } from "../application";
import { createPlatformGateway } from "../createPlatformGateway";
import { createHttpApplicationGateway } from ".";

const REPLY: AssistantReply = {
  ok: true,
  message: "Done",
  proposals: [],
  sources: [],
};
let application: ApplicationGateway;

function completedJob() {
  return {
    id: "job-1",
    status: "completed" as const,
    progressId: null,
    result: REPLY,
    error: "",
    errorType: "",
    httpStatus: null,
    interactionId: "interaction-1",
    cancelRequested: false,
    createdAt: "2026-08-18T19:00:00+00:00",
    startedAt: "2026-08-18T19:00:00+00:00",
    finishedAt: "2026-08-18T19:00:01+00:00",
  };
}

function queuedJob() {
  return {
    ...completedJob(),
    status: "queued" as const,
    result: null,
    interactionId: null,
    startedAt: null,
    finishedAt: null,
  };
}

function cancelledJob() {
  return {
    ...queuedJob(),
    status: "cancelled" as const,
    cancelRequested: true,
    finishedAt: "2026-08-18T19:00:01+00:00",
  };
}

beforeEach(() => {
  application = createHttpApplicationGateway(createPlatformGateway());
  application.worlds.select("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("assistant job API", () => {
  it("sends the client idempotency key and returns a completed job", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        response({ ok: true, created: true, coalesced: false, job: completedJob() }, 202),
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await application.assistant.chat(
      "Who is Tarek?",
      [],
      undefined,
      undefined,
      undefined,
      "request-12345678",
    );

    expect(result).toEqual(REPLY);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/assistant/jobs");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "Content-Type": "application/json",
      "Idempotency-Key": "request-12345678",
    });
    expect(JSON.parse(String(init.body))).toMatchObject({
      worldId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      question: "Who is Tarek?",
    });
  });

  it("sends extraction mode and its explicit chapter scope", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      response({
        ok: true,
        created: true,
        coalesced: false,
        job: completedJob(),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await application.assistant.chat(
      "Update world",
      [],
      undefined,
      ["c2"],
      { runBatches: true, progressId: "progress-1", mode: "world_extraction" },
      "request-extraction",
    );

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
      chapterIds: ["c2"],
      runBatches: true,
      progressId: "progress-1",
      mode: "world_extraction",
    });
  });

  it("retries an ambiguous network failure with the exact same idempotency key", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("connection reset"))
      .mockResolvedValueOnce(
        response({ ok: true, created: false, coalesced: false, job: completedJob() }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await application.assistant.chat(
      "Who is Tarek?",
      [],
      undefined,
      undefined,
      undefined,
      "request-stable-key",
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      expect(init.headers).toMatchObject({ "Idempotency-Key": "request-stable-key" });
    }
  });

  it.each([
    ["Chromium", "Failed to fetch"],
    ["Firefox", "NetworkError when attempting to fetch resource."],
    ["Safari", "Load failed"],
  ])("tells a lost connection apart, whatever %s says", async (_browser, wording) => {
    const original = new TypeError(wording);
    const fetchMock = vi.fn().mockRejectedValue(original);
    vi.stubGlobal("fetch", fetchMock);

    const failure = await application.assistant.chat("Who is Tarek?").catch((error) => error);

    expect(failure).toBeInstanceOf(NetworkFailure);
    // Still a TypeError for every other caller; the browser's text is only in the cause.
    expect(failure).toBeInstanceOf(TypeError);
    expect(failure.message).toBe(
      "Quiltor ist gerade nicht erreichbar. Prüfe deine Verbindung und versuche es erneut.",
    );
    expect(failure.cause).toBe(original);
    // The retry with the same key happens as before.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not call a TypeError from our own code a lost connection", async () => {
    // The server answered, but the job in it is unusable: decoding throws a TypeError.
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ ok: true, created: true, job: null }, 202)),
    );

    const failure = await application.assistant.chat("Who is Tarek?").catch((error) => error);

    expect(failure).toBeInstanceOf(TypeError);
    expect(failure).not.toBeInstanceOf(NetworkFailure);
  });

  it("leaves a user's abort an abort", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockImplementation(() => {
      controller.abort();
      return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
    });
    vi.stubGlobal("fetch", fetchMock);

    const failure = await application.assistant
      .chat("Who is Tarek?", [], controller.signal)
      .catch((error) => error);

    expect(failure).toMatchObject({ name: "AbortError" });
    expect(failure).not.toBeInstanceOf(NetworkFailure);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the server's AI", undefined],
    ["a browser AI", { kind: "webllm", grammar: true } as AssistantEngineWire],
  ])("names the job of %s that is created after the abort (T-576)", async (_, engine) => {
    let answer!: (created: Response) => void;
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) => {
      return new Promise<Response>((resolve) => {
        answer = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const created = vi.fn();
    const asked = application.assistant.chat(
      "Who is Tarek?",
      [],
      controller.signal,
      undefined,
      undefined,
      "held-key",
      created,
      engine,
    );
    controller.abort();
    // The author is let go at once, the request is not cut off.
    await expect(asked).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).not.toBe(true);
    expect(created).not.toHaveBeenCalled();

    answer(response({ ok: true, created: true, coalesced: false, job: queuedJob() }, 202));
    await vi.waitFor(() =>
      expect(created).toHaveBeenCalledWith(expect.objectContaining({ id: "job-1" })),
    );
    // Named, and nothing more: no wait for it begins.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not create the job again after an abort, nor when it comes first", async () => {
    let fail!: (error: Error) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((_, reject) => {
          fail = reject;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const asked = application.assistant.chat("Who is Tarek?", [], controller.signal);
    controller.abort();
    await expect(asked).rejects.toMatchObject({ name: "AbortError" });
    fail(new TypeError("Failed to fetch"));
    await new Promise((resolve) => setTimeout(resolve));
    await expect(
      application.assistant.chat("Who is Tarek?", [], controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cancels a job in the world it was asked for, also when another one is open", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      response({ ok: true, job: cancelledJob() }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await application.assistant.cancelJob("job-1", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({
      id: "job-1",
      worldId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
  });

  it("reports the durable server job before resuming it through the polling endpoint", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        response({ ok: true, created: true, coalesced: false, job: queuedJob() }, 202),
      )
      .mockResolvedValueOnce(response({ ok: true, job: completedJob() }));
    vi.stubGlobal("fetch", fetchMock);
    const created = vi.fn();

    await expect(
      application.assistant.chat(
        "Continue",
        [],
        undefined,
        undefined,
        undefined,
        "request-resume-key",
        created,
      ),
    ).resolves.toEqual(REPLY);

    expect(created).toHaveBeenCalledWith(expect.objectContaining({ status: "queued" }));
    expect(fetchMock.mock.calls[1][0]).toBe(
      "/api/assistant/job?id=job-1&world=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
  });

  it("keeps polling the confirmed job after a temporary server outage", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        response({ ok: true, created: true, coalesced: false, job: queuedJob() }, 202),
      )
      .mockResolvedValueOnce(response({ error: { code: "unavailable" } }, 503))
      .mockResolvedValueOnce(response({ ok: true, job: completedJob() }));
    vi.stubGlobal("fetch", fetchMock);
    const created = vi.fn();

    const result = application.assistant.chat(
      "Continue",
      [],
      undefined,
      undefined,
      undefined,
      "request-durable-key",
      created,
    );
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(1000);

    await expect(result).resolves.toEqual(REPLY);
    expect(created).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/assistant/jobs")).toHaveLength(1);
    expect(fetchMock.mock.calls.slice(1).map(([url]) => url)).toEqual([
      "/api/assistant/job?id=job-1&world=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "/api/assistant/job?id=job-1&world=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ]);
  });

  it("tells what an open job waits for: a place, the connection, or only its answer (T-585)", async () => {
    vi.useFakeTimers();
    const say = (job: object) => async () => response({ ok: true, job });
    const running = { ...queuedJob(), status: "running" as const };
    const lost = () => Promise.reject(new TypeError("Failed to fetch"));
    let now: () => Promise<Response> = say(queuedJob());
    vi.stubGlobal(
      "fetch",
      vi.fn(() => now()),
    );
    const waits: AssistantJobWait[] = [];
    const last = () => waits.at(-1);
    const reply = application.assistant.wait("job-1", undefined, (wait) => waits.push(wait));
    await vi.advanceTimersByTimeAsync(3_000);
    // A job is queued for a moment before every run: nothing to tell yet.
    expect(waits.every((wait) => wait === null)).toBe(true);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(last()).toBe("queued");
    now = say(running);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(last()).toBeNull();
    now = lost;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(last()).toBe("unreachable");
    now = say(running);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(last()).toBeNull();
    now = say(completedJob());
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(reply).resolves.toEqual(REPLY);
  });

  const hanging = (_url: string, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });

  /** An answer whose pieces come `every` ms; without its end it goes silent after them. */
  const inPieces =
    (pieces: string[], every: number, ends: boolean) =>
    async (_url: string, init?: RequestInit): Promise<Response> => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          pieces.forEach((piece, index) => {
            setTimeout(() => controller.enqueue(encoder.encode(piece)), (index + 1) * every);
          });
          if (ends) setTimeout(() => controller.close(), pieces.length * every);
          init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
        },
      });
      return new Response(body, { status: 200 });
    };

  it("lets a long answer arrive on a slow line (F-576s9-1)", async () => {
    vi.useFakeTimers();
    const text = JSON.stringify({ ok: true, job: completedJob() });
    const size = Math.ceil(text.length / 4);
    const pieces = [0, 1, 2, 3].map((index) => text.slice(index * size, (index + 1) * size));
    const fetchMock = vi.fn(inPieces(pieces, 15_000, true));
    vi.stubGlobal("fetch", fetchMock);
    const waits: AssistantJobWait[] = [];
    const reply = application.assistant.wait("job-1", undefined, (wait) => waits.push(wait));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(waits).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(reply).resolves.toEqual(REPLY);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up an answer that goes silent on its way, and asks again (F-576s9-1)", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn(inPieces(['{"ok":true,'], 15_000, false))
      .mockImplementationOnce(inPieces(['{"ok":true,'], 15_000, false))
      .mockImplementationOnce(async () => response({ ok: true, job: completedJob() }));
    vi.stubGlobal("fetch", fetchMock);
    const waits: AssistantJobWait[] = [];
    const reply = application.assistant.wait("job-1", undefined, (wait) => waits.push(wait));
    await vi.advanceTimersByTimeAsync(34_999);
    expect(waits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(waits).toEqual(["unreachable"]);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(reply).resolves.toEqual(REPLY);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("ends at once when it is left while a poll is open (F-576s8-3)", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(hanging);
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const waits: AssistantJobWait[] = [];
    const failed = vi.fn();
    application.assistant
      .wait("job-1", controller.signal, (wait) => waits.push(wait))
      .catch(failed);
    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "AbortError" }));
    expect(waits).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("gives up a poll that is never answered, and asks again (T-585)", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn(hanging)
      .mockImplementationOnce(hanging)
      .mockImplementationOnce(async () => response({ ok: true, job: completedJob() }));
    vi.stubGlobal("fetch", fetchMock);
    const waits: AssistantJobWait[] = [];
    const reply = application.assistant.wait("job-1", undefined, (wait) => waits.push(wait));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(waits).toEqual(["unreachable"]);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(reply).resolves.toEqual(REPLY);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("sends cancellation to the selected world's server job", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response({ ok: true, job: cancelledJob() }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(application.assistant.cancelJob("job-1")).resolves.toMatchObject({
      status: "cancelled",
      cancelRequested: true,
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/assistant/job/cancel");
    expect(JSON.parse(String(init.body))).toEqual({
      id: "job-1",
      worldId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
  });

  it("maps a server-cancelled wait and a local abort to AbortError", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ ok: true, job: cancelledJob() })));
    await expect(application.assistant.wait("job-1")).rejects.toMatchObject({
      name: "AbortError",
    });

    const controller = new AbortController();
    controller.abort();
    await expect(application.assistant.wait("job-2", controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("hands a client engine's failure on as its code, not as the error text", async () => {
    const failed = {
      ...queuedJob(),
      status: "failed" as const,
      error: "model not loaded",
      errorType: "engine_unavailable",
      engineError: { code: "engine_unavailable", detail: "model not loaded" },
      httpStatus: 503,
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ ok: true, job: failed })));
    await expect(application.assistant.wait("job-1")).rejects.toMatchObject({
      params: { engineError: { code: "engine_unavailable", detail: "model not loaded" } },
    });
  });

  it("hands any other failure on as its code and never throws the server's text", async () => {
    const detail = "The local model did not complete the request within 300 seconds.";
    const failed = {
      ...queuedJob(),
      status: "failed" as const,
      error: detail,
      errorType: "timeout",
      httpStatus: 504,
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ ok: true, job: failed })));
    await expect(application.assistant.wait("job-1")).rejects.toMatchObject({
      message: "Assistant request failed.",
      params: { jobError: { code: "timeout", detail } },
    });
  });

  it("scopes assistant progress to the selected world", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response({ ok: true, progress: null }));
    vi.stubGlobal("fetch", fetchMock);

    await application.assistant.progress("progress/a");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/assistant/progress?id=progress%2Fa&world=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      expect.objectContaining({ cache: "no-store" }),
    );
  });
});

describe("usage limits through the job API (T-584)", () => {
  it("hands the reset time of a job a limit stopped on to the words", async () => {
    const stopped = {
      ...completedJob(),
      status: "failed" as const,
      result: null,
      errorType: "assistant.quota_exceeded",
      httpStatus: 429,
      resetAt: "2027-01-04T00:00:00Z",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ ok: true, created: true, job: stopped }, 202)),
    );

    const error = await application.assistant.chat("Who is Tarek?").catch((caught) => caught);

    expect(error.params.jobError).toEqual({
      code: "assistant.quota_exceeded",
      resetAt: "2027-01-04T00:00:00Z",
    });
  });

  it("keeps the code and reset time of a submit refused for usage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response(
          {
            ok: false,
            error: {
              code: "assistant.quota_exceeded",
              retryable: false,
              params: { scope: "day", resetAt: "2026-12-22T00:00:00Z" },
            },
          },
          429,
        ),
      ),
    );

    const error = await application.assistant.chat("Who is Tarek?").catch((caught) => caught);

    expect(error.code).toBe("assistant.quota_exceeded");
    expect(error.params).toMatchObject({ scope: "day", resetAt: "2026-12-22T00:00:00Z" });
  });

  it("reads the usage answer and refuses a malformed one", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ ok: true, metered: false }))
      .mockResolvedValueOnce(response({ ok: true, metered: true, day: { percent: 10 } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(application.assistant.usage()).resolves.toEqual({ metered: false });
    await expect(application.assistant.usage()).rejects.toThrow("Not an assistant usage");
    expect(fetchMock.mock.calls[0][0]).toBe("/api/assistant/usage");
  });
});

describe("the job contract (T-305)", () => {
  const answered = (...answers: object[]) => {
    const fetchMock = vi.fn();
    for (const answer of answers) fetchMock.mockResolvedValueOnce(response(answer));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  const sent = (fetchMock: ReturnType<typeof answered>) =>
    JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
  const failure = (answer: object) => {
    answered(answer);
    return application.assistant.wait("job").catch((error) => error);
  };

  it("sends a question as the request contract has it", async () => {
    const fetchMock = answered({ ok: true, created: true, job: completedJob() });
    const { question, history } = chatRequestFixture;
    await application.assistant.chat(question, history as AssistantHistoryMessage[]);
    expect(sent(fetchMock)).toEqual(chatRequestFixture);
  });

  it("sends an extraction on the browser's engine as the request contract has it", async () => {
    const fetchMock = answered({ ok: true, created: true, job: completedJob() });
    const { question, chapterIds, runBatches, progressId, resumeFrom, engine, engineModel } =
      extractionRequestFixture;
    await application.assistant.chat(
      question,
      [],
      undefined,
      chapterIds,
      { runBatches, progressId, resumeFrom, mode: "world_extraction" },
      "request-contract",
      undefined,
      { ...engine, model: engineModel } as AssistantEngineWire,
    );
    expect(sent(fetchMock)).toEqual(extractionRequestFixture);
  });

  it("follows a queued job to its partial reply", async () => {
    vi.useFakeTimers();
    answered(queuedFixture, partialFixture);
    const created = vi.fn();
    const reply = application.assistant.chat(
      "x",
      [],
      undefined,
      undefined,
      undefined,
      "k",
      created,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const { extraction, resume } = await reply;
    expect(extraction).toEqual(partialFixture.job.result.extraction);
    expect(resume).toEqual({ jobId: partialFixture.job.id, part: 3 });
    expect(created).toHaveBeenCalledWith(
      expect.objectContaining({ id: queuedFixture.job.id, status: "queued", engine: "server" }),
    );
  });

  it("hands on why the author's own engine or an extraction failed", async () => {
    for (const fixture of [failedEngineFixture, failedExtractionFixture]) {
      const error = await failure(fixture);
      expect(error.params).toEqual({ engineError: fixture.job.engineError });
    }
  });

  it("hands on where a failed extraction can be gone on from (T-346)", async () => {
    const { ok, job } = failedExtractionFixture;
    const error = await failure({ ok, job: { ...job, resumePart: 4 } });
    expect(error.params.resume).toEqual({ jobId: job.id, part: 4 });
  });

  it("hands on a usage limit with its reset", async () => {
    const { errorType, error: detail, resetAt } = failedQuotaFixture.job;
    const error = await failure(failedQuotaFixture);
    expect(error.params).toEqual({ jobError: { code: errorType, detail, resetAt } });
  });

  it("ends a cancelled job as an abort", async () => {
    expect(await failure(cancelledFixture)).toMatchObject({ name: "AbortError" });
  });
});
