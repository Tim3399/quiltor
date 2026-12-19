import { describe, expect, it } from "vitest";
import { linkedDocuments } from "../../../app/world/linkedDocuments";
import type { Manuscript } from "../../../modules/manuscript";
import type { FigureState } from "../../../modules/story-world";
import type { StoryboardState } from "../../../modules/storyboard";
import { isSameDocumentV1 } from "./documentCheck";

describe("the same manuscript, loaded twice (D-F-R2-3)", () => {
  it("counts as the same although each load gave its mentions ids of their own", async () => {
    const { buildExampleWorld } = await import("../../../../../../tests/world/index.mjs");
    const world = buildExampleWorld("de", { include: ["base"] });
    const load = () =>
      linkedDocuments(
        world.manuscript as unknown as Manuscript,
        world.figures as unknown as FigureState,
        world.storyboards as unknown as StoryboardState,
      ).manuscript;
    const draft = load();
    const server = load();
    expect(JSON.stringify(draft)).not.toBe(JSON.stringify(server));
    expect(isSameDocumentV1("manuscript", draft, server)).toBe(true);
  });

  it("still tells a changed text apart", async () => {
    const { buildExampleWorld } = await import("../../../../../../tests/world/index.mjs");
    const world = buildExampleWorld("de", { include: ["base"] });
    const manuscript = world.manuscript as unknown as Manuscript;
    const changed = {
      ...manuscript,
      chapters: manuscript.chapters.map((chapter, index) =>
        index === 0 ? { ...chapter, body: `${chapter.body} Neu.` } : chapter,
      ),
    };
    expect(isSameDocumentV1("manuscript", changed, manuscript)).toBe(false);
  });
});
