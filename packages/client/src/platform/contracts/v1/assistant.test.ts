import { describe, expect, it } from "vitest";
import { type AssistantReplyWireV1, decodeAssistantReplyV1 } from "./assistant";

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
        { ...entry, reason: "world_too_large" },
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

    it("remembers that it could not read every entry", () => {
      const read = (missing: unknown) => decode({ ...scope, complete: false, missing });
      expect(read([entry, null])).toMatchObject({ missing: [entry], missingUnreadable: true });
      expect(read([null])).toMatchObject({ missing: [], missingUnreadable: true });
      expect(read([])).toEqual({ ...scope, complete: false, missing: [] });
      expect(read(undefined)).toEqual({ ...scope, complete: false, missing: [] });
    });

    it("belongs to an incomplete result only", () => {
      expect(decode({ ...scope, complete: true, missing: [entry] })).toEqual(scope);
      expect(decode(scope)).toEqual(scope);
      expect(decode(null)).toBeNull();
      expect(decode(undefined)).toBeUndefined();
    });
  });
});
