import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import chapterTimeline from "../../../../../contracts/fixtures/application-api/history/chapter-timeline.v1.json";
import historyLog from "../../../../../contracts/fixtures/application-api/history/log.v1.json";
import restoreRequest from "../../../../../contracts/fixtures/application-api/history/restore-request.v1.json";
import restoreResponse from "../../../../../contracts/fixtures/application-api/history/restore-response.v1.json";
import { response } from "../../test/response";
import { type HistoryGateway, isComparisonBusy } from "../application";
import { createHistoryHttpGateway } from "./history";
import { createHttpApplicationState } from "./request";

const WORLD_ID = "world with / reserved?";

afterEach(() => vi.unstubAllGlobals());

describe("history HTTP port", () => {
  it("encodes history selectors and appends the selected world to existing queries", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ ok: true, commits: [] }))
      .mockResolvedValueOnce(
        response({ ok: true, diff: "difference", newFiles: ["Kapitel 1"], mode: "line" }),
      )
      .mockResolvedValueOnce(response({ ok: true, isNew: false, text: "Historischer Text" }))
      .mockResolvedValueOnce(
        response({
          ok: true,
          selected: {
            available: true,
            exists: true,
            text: "Neu",
            marks: [{ from: 0, to: 3, kind: "bold" }],
          },
          previous: {
            available: true,
            exists: true,
            text: "Alt",
            marks: [{ from: 0, to: 3, kind: "italic" }],
          },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const state = createHttpApplicationState();
    state.activeWorldId = WORLD_ID;
    const history = createHistoryHttpGateway(state);

    await history.log();
    await expect(history.diff("feature/Änderung?", false, true)).resolves.toEqual({
      ok: true,
      diff: "difference",
      newFiles: ["Kapitel 1"],
      mode: "line",
    });
    await history.textVersion("HEAD~1", 7, "Ankunft & Abschied");
    await expect(history.chapterComparison("HEAD~1", "chapter / ä")).resolves.toEqual({
      ok: true,
      selected: {
        available: true,
        exists: true,
        text: "Neu",
        marks: [{ from: 0, to: 3, kind: "bold" }],
      },
      previous: {
        available: true,
        exists: true,
        text: "Alt",
        marks: [{ from: 0, to: 3, kind: "italic" }],
      },
    });

    const encodedWorld = encodeURIComponent(WORLD_ID);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `/api/history?world=${encodedWorld}`,
      `/api/history/diff?ref=${encodeURIComponent("feature/Änderung?")}&mode=line&all=1&world=${encodedWorld}`,
      `/api/history/chapter-text?ref=${encodeURIComponent("HEAD~1")}&chapter=7&title=${encodeURIComponent("Ankunft & Abschied")}&world=${encodedWorld}`,
      `/api/history/chapter-comparison?ref=${encodeURIComponent("HEAD~1")}&chapterId=${encodeURIComponent("chapter / ä")}&world=${encodedWorld}`,
    ]);
  });

  it("restores a version by posting its id to the selected world", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(restoreResponse));
    vi.stubGlobal("fetch", fetchMock);
    const state = createHttpApplicationState();
    state.activeWorldId = WORLD_ID;

    await expect(
      createHistoryHttpGateway(state).restore(restoreRequest.id, "click-0001"),
    ).resolves.toBeUndefined();

    expect(fetchMock).toHaveBeenCalledWith(
      `/api/history/restore?world=${encodeURIComponent(WORLD_ID)}`,
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "click-0001" },
        body: JSON.stringify(restoreRequest),
      }),
    );
  });

  it("passes the kinds and changed names of the history contract through", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(historyLog)));
    const state = createHttpApplicationState();
    state.activeWorldId = WORLD_ID;

    const { commits } = await createHistoryHttpGateway(state).log();

    expect(commits.map((commit) => commit.kind)).toEqual([
      "before-restore",
      "changes",
      "cloud-sync",
      "automatic",
      "manual",
    ]);
    expect(commits[1]?.changes).toEqual({ chapters: ["Der Hafen"], profiles: [] });
  });

  it("uses the public diff defaults without inventing world scope", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(response({ ok: true, diff: "", newFiles: [], mode: "word" }));
    vi.stubGlobal("fetch", fetchMock);

    await createHistoryHttpGateway(createHttpApplicationState()).diff();

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/history/diff?ref=WORK&mode=word&all=0",
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  describe("while no place for a comparison is free (T-692)", () => {
    const busy = () =>
      response({ ok: false, error: { code: "history.comparison_busy", retryable: true } }, 503);
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("asks again a few times, waiting longer each time", async () => {
      const answer = { ok: true, diff: "", newFiles: [], mode: "word" };
      const fetchMock = vi
        .fn()
        .mockImplementation(async () =>
          fetchMock.mock.calls.length < 4 ? busy() : response(answer),
        );
      vi.stubGlobal("fetch", fetchMock);
      const result = createHistoryHttpGateway(createHttpApplicationState()).diff();
      for (const [wait, calls] of [
        [0, 1],
        [999, 1],
        [1, 2],
        [1999, 2],
        [1, 3],
        [3999, 3],
        [1, 4],
      ]) {
        await vi.advanceTimersByTimeAsync(wait);
        expect(fetchMock).toHaveBeenCalledTimes(calls);
      }
      await expect(result).resolves.toEqual(answer);
    });

    it("says so when it stays like that", async () => {
      const fetchMock = vi.fn().mockImplementation(async () => busy());
      vi.stubGlobal("fetch", fetchMock);
      const history = createHistoryHttpGateway(createHttpApplicationState());
      const result = expect(history.chapterComparison("HEAD", "c")).rejects.toSatisfy(
        isComparisonBusy,
      );
      await vi.advanceTimersByTimeAsync(7000);
      await result;
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it("asks the same world again, also where another one was opened meanwhile", async () => {
      const answer = { ok: true, diff: "", newFiles: [], mode: "word" };
      const fetchMock = vi.fn().mockResolvedValueOnce(busy()).mockResolvedValue(response(answer));
      vi.stubGlobal("fetch", fetchMock);
      const state = createHttpApplicationState();
      state.activeWorldId = "first";
      const result = createHistoryHttpGateway(state).diff();
      state.activeWorldId = "second";
      await vi.advanceTimersByTimeAsync(1000);
      await expect(result).resolves.toEqual(answer);
      const url = "/api/history/diff?ref=WORK&mode=word&all=0&world=first";
      expect(fetchMock.mock.calls.map(([asked]) => asked)).toEqual([url, url]);
    });

    it.each<[string, (history: HistoryGateway, signal: AbortSignal) => Promise<unknown>]>([
      ["comparison", (history, signal) => history.diff("HEAD", true, false, signal)],
      ["chapter", (history, signal) => history.chapterComparison("HEAD", "c", signal)],
      ["timeline", (history, signal) => history.chapterTimeline("c", { signal })],
    ])("does not ask again for a %s nobody waits for any more", async (_name, ask) => {
      const fetchMock = vi.fn().mockImplementation(async () => busy());
      vi.stubGlobal("fetch", fetchMock);
      const controller = new AbortController();
      const history = createHistoryHttpGateway(createHttpApplicationState());
      const result = expect(ask(history, controller.signal)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await vi.advanceTimersByTimeAsync(7000);
      await result;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  // T-86 part 3: the timeline answer is checked, unlike the older history calls.
  it("decodes a chapter timeline page and asks for the selected world's chapter", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(chapterTimeline));
    vi.stubGlobal("fetch", fetchMock);
    const state = createHttpApplicationState();
    state.activeWorldId = WORLD_ID;
    const controller = new AbortController();

    const page = await createHistoryHttpGateway(state).chapterTimeline("chapter / ä", {
      limit: 20,
      before: "a".repeat(64),
      signal: controller.signal,
    });

    expect(page).toEqual({
      entries: chapterTimeline.entries,
      skipped: chapterTimeline.skipped,
      next: chapterTimeline.next,
    });
    expect(page.entries.map((entry) => entry.change)).toEqual([
      "edited",
      "unknown",
      "deleted",
      "created",
    ]);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(
      `/api/history/chapter-timeline?chapterId=${encodeURIComponent("chapter / ä").replace(/%20/g, "+")}&limit=20&before=${"a".repeat(64)}&world=${encodeURIComponent(WORLD_ID)}`,
    );
    expect(init).toEqual(expect.objectContaining({ signal: controller.signal }));
  });

  it("refuses a timeline answer with an unknown change or a missing field", async () => {
    const [first, ...rest] = chapterTimeline.entries;
    const broken = [
      { ...chapterTimeline, entries: [{ ...first, change: "moved" }, ...rest] },
      { ...chapterTimeline, entries: [{ ...first, kind: "nightly" }, ...rest] },
      { ok: true, entries: chapterTimeline.entries, next: null },
      { ...chapterTimeline, next: 7 },
    ];
    for (const body of broken) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(body)));
      await expect(
        createHistoryHttpGateway(createHttpApplicationState()).chapterTimeline("c"),
      ).rejects.toMatchObject({ code: "invalid_response" });
    }
  });
});
