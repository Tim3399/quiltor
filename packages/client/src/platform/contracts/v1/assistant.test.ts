import { describe, expect, it } from "vitest";
import meteredFixture from "../../../../../../contracts/fixtures/application-api/assistant-usage/metered.v1.json";
import unknownFixture from "../../../../../../contracts/fixtures/application-api/assistant-usage/unknown.v1.json";
import unmeteredFixture from "../../../../../../contracts/fixtures/application-api/assistant-usage/unmetered.v1.json";
import {
  type AssistantJobWireV1,
  type AssistantReplyWireV1,
  decodeAssistantJobV1,
  decodeAssistantReplyV1,
  decodeAssistantUsageV1,
} from "./assistant";

describe("assistant wire v1", () => {
  it("preserves Storyboard planning provenance and its card target", () => {
    const wire: AssistantReplyWireV1 = {
      ok: true,
      message: "Planning context found.",
      proposals: [],
      contextClassesUsed: ["canon", "planning"],
      sources: [
        {
          id: "storyboard:turning-point",
          kind: "storyboard",
          contextClass: "planning",
          title: "Turning point",
          text: "Possible turn",
          target: {
            workspace: "storyboard",
            id: "turning-point",
            boardId: "plot-board",
          },
        },
      ],
    };

    expect(decodeAssistantReplyV1(wire).sources).toEqual([
      expect.objectContaining({
        contextClass: "planning",
        target: {
          workspace: "storyboard",
          id: "turning-point",
          boardId: "plot-board",
        },
      }),
    ]);
    expect(decodeAssistantReplyV1(wire).contextClassesUsed).toEqual(["canon", "planning"]);
  });

  describe("what a world extraction did not read (T-416)", () => {
    const decode = (extraction: AssistantReplyWireV1["extraction"]) =>
      decodeAssistantReplyV1({ ok: true, message: "", proposals: [], sources: [], extraction })
        .extraction;
    const scope = { chapterIds: ["c1"], chapterCount: 1, groupCount: 1 };
    const entry = {
      chapterId: "c1",
      chapterTitle: "Der Hafen",
      scope: "chapter",
      reason: "timeout",
    };

    it("keeps every known scope and reason", () => {
      const missing = [
        { ...entry, scope: "from", startsWith: "Am Abend", reason: "validation" },
        { ...entry, scope: "range", startsWith: "Der Regen", reason: "engine" },
        { ...entry, scope: "note", reason: "not_picked_up" },
        { ...entry, reason: "too_long" },
        { ...entry, reason: "context_too_large" },
        { ...entry, reason: "stopped" },
        { ...entry, reason: "other" },
        entry,
      ];
      expect(decode({ ...scope, complete: false, missing })).toEqual({
        ...scope,
        complete: false,
        missing,
      });
    });

    it("takes an unknown reason or scope as the widest thing it can mean", () => {
      const missing = [
        { ...entry, scope: "paragraph", startsWith: "Am Abend", reason: "solar_flare" },
        { ...entry, scope: "from" },
        { ...entry, scope: "range", startsWith: "" },
        { ...entry, scope: 7, reason: null },
        null,
        "c1",
        { chapterId: "c1" },
        { chapterTitle: "Der Hafen" },
      ];
      expect(decode({ ...scope, complete: false, missing })?.missing).toEqual([
        { ...entry, reason: "other" },
        entry,
        entry,
        { ...entry, reason: "other" },
      ]);
      expect(decode({ ...scope, complete: false, missing: "all" })?.missing).toEqual([]);
    });

    it("belongs to an incomplete result only", () => {
      expect(decode({ ...scope, complete: true, missing: [entry] })).toEqual(scope);
      expect(decode(scope)).toEqual(scope);
      expect(decode(null)).toBeNull();
      expect(decode(undefined)).toBeUndefined();
    });
  });
});

describe("usage limits on the wire (T-584)", () => {
  const failed: AssistantJobWireV1 = {
    id: "job-1",
    status: "failed",
    error: "",
    errorType: "assistant.quota_exceeded",
    httpStatus: 429,
    cancelRequested: false,
    createdAt: "2026-12-21T15:00:00Z",
  };

  it("keeps the reset time of a failed job", () => {
    const job = decodeAssistantJobV1({ ...failed, resetAt: "2027-01-04T00:00:00Z" });
    expect(job.resetAt).toBe("2027-01-04T00:00:00Z");
    expect(job.errorType).toBe("assistant.quota_exceeded");
  });

  it.each([null, undefined, "tomorrow", 7])("leaves out a reset time of %s", (resetAt) => {
    const job = decodeAssistantJobV1({ ...failed, resetAt: resetAt as never });
    expect(job).not.toHaveProperty("resetAt");
  });

  it("reads the metered and the unmetered answer of the contract", () => {
    expect(decodeAssistantUsageV1(meteredFixture)).toEqual({
      metered: true,
      day: { percent: 42, resetAt: "2026-12-22T00:00:00Z" },
      month: { percent: 7, resetAt: "2027-01-04T00:00:00Z" },
    });
    expect(decodeAssistantUsageV1(unmeteredFixture)).toEqual({ metered: false });
    expect(decodeAssistantUsageV1(unknownFixture)).toBeNull();
  });

  it("drops a field the contract does not have", () => {
    const decoded = decodeAssistantUsageV1({ ...meteredFixture, spentMicro: 210000 });
    expect(decoded).not.toHaveProperty("spentMicro");
  });

  it.each([
    ["no object", null],
    ["not ok", { ...meteredFixture, ok: false }],
    ["no metered flag", { ok: true }],
    ["no month", { ok: true, metered: true, day: meteredFixture.day }],
    ["a percent above 100", { ...meteredFixture, day: { ...meteredFixture.day, percent: 101 } }],
    ["a fraction", { ...meteredFixture, day: { ...meteredFixture.day, percent: 4.5 } }],
    [
      "a reset time with an offset",
      { ...meteredFixture, month: { percent: 7, resetAt: "2027-01-04T00:00:00+01:00" } },
    ],
  ])("refuses an answer with %s", (_, value) => {
    expect(() => decodeAssistantUsageV1(value)).toThrow("Not an assistant usage v1 answer.");
  });
});
