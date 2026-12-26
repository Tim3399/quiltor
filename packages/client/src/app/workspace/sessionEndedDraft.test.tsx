import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { common } from "../../../../../locales/de/common";
import { I18nProvider } from "../../i18n";
import type { Manuscript } from "../../modules/manuscript";
import type { FigureState } from "../../modules/story-world";
import type { StoryboardState } from "../../modules/storyboard";
import { ApplicationGatewayError, quiltorClient } from "../../platform";
import { linkedDocuments } from "../world/linkedDocuments";
import { draftChanges, removeAllDrafts, removeDraft } from "./draftStore";
import { keptDraft, seedV1Draft } from "./draftTestSupport";
import { keepsDraft, useAutosave } from "./useAutosave";

function wrapper({ children }: { children: ReactNode }) {
  return <I18nProvider>{children}</I18nProvider>;
}

const sessionEnded = () =>
  new ApplicationGatewayError("Bitte melde dich an, um fortzufahren.", "auth.unauthenticated", {
    category: "unauthorized",
  });

const ADA = { sub: "ada", worldId: "world-a" };
const BEN = { sub: "ben", worldId: "world-a" };

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("a save refused because the session ended (T-58 P7b)", () => {
  it("keeps the text dirty, asks to sign in and hands over the unsaved value", async () => {
    const save = vi.fn().mockRejectedValue(sessionEnded());
    const onUnsaved = vi.fn();
    const { result, rerender } = renderHook(
      ({ value }) => useAutosave(value, save, undefined, { onUnsaved }),
      { initialProps: { value: { body: "gespeichert" } }, wrapper },
    );
    const typed = { body: "neu getippt" };
    rerender({ value: typed });

    await act(async () => result.current.retry());

    expect(result.current.phase).toBe("error");
    expect(result.current.signInRequired).toBe(true);
    expect(result.current.isDirty()).toBe(true);
    expect(onUnsaved).toHaveBeenCalledWith(typed, {
      kind: "failed",
      reason: expect.any(ApplicationGatewayError),
    });
  });

  it("saves on retry after signing in again and lets go of the draft", async () => {
    const save = vi.fn().mockRejectedValueOnce(sessionEnded()).mockResolvedValue(undefined);
    const onSaved = vi.fn();
    const { result, rerender } = renderHook(
      ({ value }) => useAutosave(value, save, undefined, { onSaved }),
      { initialProps: { value: { body: "gespeichert" } }, wrapper },
    );
    const typed = { body: "neu getippt" };
    rerender({ value: typed });
    await act(async () => result.current.retry());
    expect(onSaved).not.toHaveBeenCalled();

    await act(async () => result.current.retry());

    expect(save).toHaveBeenLastCalledWith(typed);
    expect(result.current.phase).toBe("saved");
    expect(result.current.signInRequired).toBe(false);
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("does not ask to sign in for any other failure, as in local mode", async () => {
    const save = vi.fn().mockRejectedValue(new TypeError("Network connection failed"));
    const onUnsaved = vi.fn();
    const { result, rerender } = renderHook(
      ({ value }) => useAutosave(value, save, undefined, { onUnsaved }),
      { initialProps: { value: { body: "gespeichert" } }, wrapper },
    );
    rerender({ value: { body: "neu" } });
    await act(async () => result.current.retry());

    expect(result.current.phase).toBe("error");
    expect(result.current.signInRequired).toBe(false);
    // Handed over all the same; whether it is a moment to keep a draft is keepsDraft's to say.
    expect(onUnsaved).toHaveBeenCalledOnce();
  });
});

describe("a save refused because the account is over its world limit (F-268-18)", () => {
  // The text the HTTP boundary puts on a 403 world.quota (platform/http/request.test.ts).
  const overQuota = () =>
    new ApplicationGatewayError(common.errorWorldQuota, "world.quota", { category: "forbidden" });

  it("shows the German quota sentence and keeps the unsaved text as a draft", async () => {
    const save = vi.fn().mockRejectedValue(overQuota());
    const onUnsaved = vi.fn();
    const { result, rerender } = renderHook(
      ({ value }) => useAutosave(value, save, undefined, { onUnsaved }),
      { initialProps: { value: { body: "gespeichert" } }, wrapper },
    );
    const typed = { body: "neu getippt" };
    rerender({ value: typed });

    await act(async () => result.current.retry());

    expect(result.current.phase).toBe("error");
    expect(result.current.error).toBe(
      "Du hast die Höchstzahl an Welten oder den Speicherplatz für deine Welten erreicht. Lösche eine Welt und leere den Papierkorb („Endgültig löschen“), dann ist wieder Platz. Eine Welt im Papierkorb zählt noch mit.",
    );
    expect(result.current.signInRequired).toBe(false);
    expect(result.current.isDirty()).toBe(true);
    expect(onUnsaved).toHaveBeenCalledWith(typed, {
      kind: "failed",
      reason: expect.any(ApplicationGatewayError),
    });
    expect(keepsDraft(overQuota())).toBe(true);
  });
});

describe("a draft kept up to 3.26.2", () => {
  it("is still found under the user, the world and the family, and by nobody else", () => {
    seedV1Draft(ADA, "manuscript", { chapters: [] }, 7);
    expect(keptDraft(ADA, "manuscript")).toMatchObject({
      family: "manuscript",
      baseRevision: 7,
      value: { chapters: [] },
    });
    expect(keptDraft(ADA, "figures")).toBeNull();
    expect(keptDraft({ ...ADA, worldId: "world-b" }, "manuscript")).toBeNull();
    expect(keptDraft(BEN, "manuscript")).toBeNull();
  });

  it("goes when it is removed, and signing out removes every world's draft of that user", () => {
    seedV1Draft(ADA, "manuscript", { chapters: [] }, 1);
    seedV1Draft({ ...ADA, worldId: "world-b" }, "figures", { nodes: [] }, 2);
    seedV1Draft(BEN, "manuscript", { chapters: [] }, 3);

    removeDraft(ADA, "manuscript");
    expect(keptDraft(ADA, "manuscript")).toBeNull();
    expect(keptDraft({ ...ADA, worldId: "world-b" }, "figures")).not.toBeNull();

    removeAllDrafts("ada");
    expect(keptDraft({ ...ADA, worldId: "world-b" }, "figures")).toBeNull();
    expect(keptDraft(BEN, "manuscript")).not.toBeNull();
  });

  it("leaves everything as it was when the store throws", () => {
    const preferences = quiltorClient.platform.preferences;
    for (const method of ["set", "get", "remove", "setDurable", "keys"] as const)
      vi.spyOn(preferences, method).mockImplementation(() => {
        throw new DOMException("SecurityError");
      });
    expect(keptDraft(ADA, "manuscript")).toBeNull();
    expect(() => removeDraft(ADA, "manuscript")).not.toThrow();
    expect(() => removeAllDrafts("ada")).not.toThrow();
  });
});

describe("what a draft changes", () => {
  it("names the chapters a draft changes, adds or removes", () => {
    const loaded = {
      chapters: [
        { id: "c1", title: "Der Hafen", body: "alt" },
        { id: "c2", title: "Die Mole", body: "gleich" },
        { id: "c3", title: "Gestrichen", body: "weg" },
      ],
    };
    const draft = {
      chapters: [
        { id: "c1", title: "Der Hafen", body: "neu" },
        { id: "c2", title: "Die Mole", body: "gleich" },
        { id: "c4", title: "", body: "frisch" },
      ],
    };
    expect(draftChanges("manuscript", draft, loaded, "Ohne Titel")).toEqual([
      "Der Hafen",
      "Ohne Titel",
      "Gestrichen",
    ]);
  });
});

describe("what a draft changes, against the same world loaded again (D-F-R2-3)", () => {
  it("names only the chapter with new text, not every chapter with a mention", async () => {
    const { buildExampleWorld } = await import("../../../../../tests/world/index.mjs");
    const world = buildExampleWorld("de", { include: ["base"] });
    // Each load gives the mentions it finds in the text ids of their own.
    const load = () =>
      linkedDocuments(
        world.manuscript as unknown as Manuscript,
        world.figures as unknown as FigureState,
        world.storyboards as unknown as StoryboardState,
      ).manuscript;
    const earlier = load();
    const draft = {
      ...earlier,
      chapters: earlier.chapters.map((chapter, index) =>
        index === 0 ? { ...chapter, body: `${chapter.body} Ein neuer Satz.` } : chapter,
      ),
    };
    const loaded = load();
    expect(loaded.chapters.filter((chapter) => chapter.mentions?.length).length).toBeGreaterThan(1);
    expect(draftChanges("manuscript", draft, loaded, "Ohne Titel")).toEqual([
      earlier.chapters[0].title,
    ]);
  });
});
