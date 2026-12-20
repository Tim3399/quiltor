import { afterEach, describe, expect, it, vi } from "vitest";
import chapterTimeline from "../../../../../contracts/fixtures/application-api/history/chapter-timeline.v1.json";
import historyLog from "../../../../../contracts/fixtures/application-api/history/log.v1.json";
import restoreRequest from "../../../../../contracts/fixtures/application-api/history/restore-request.v1.json";
import restoreResponse from "../../../../../contracts/fixtures/application-api/history/restore-response.v1.json";
import { createHistoryHttpGateway } from "./history";
import { createHttpApplicationState } from "./request";

const WORLD_ID = "world with / reserved?";

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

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
