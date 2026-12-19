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
  it("tells a mention to another element apart", async () => {
    const { server, withFirstMention } = await loaded();
    const other = server.figures.find((id) => id !== withFirstMention.mention.elementId);
    if (!other) throw new Error("the base world has one element only");
    const draft = withFirstMention.replace({ ...withFirstMention.mention, elementId: other });
    expect(isSameDocumentV1("manuscript", draft, server.manuscript)).toBe(false);
  });

  it("tells a removed mention apart", async () => {
    const { server, withFirstMention } = await loaded();
    const draft = withFirstMention.replace(undefined);
    expect(isSameDocumentV1("manuscript", draft, server.manuscript)).toBe(false);
  });
});

/** The base world as a page loads it, with a way to change the first mention it finds. */
async function loaded() {
  const { buildExampleWorld } = await import("../../../../../../tests/world/index.mjs");
  const world = buildExampleWorld("de", { include: ["base"] });
  const figures = world.figures as unknown as FigureState;
  const manuscript = linkedDocuments(
    world.manuscript as unknown as Manuscript,
    figures,
    world.storyboards as unknown as StoryboardState,
  ).manuscript;
  const at = manuscript.chapters.findIndex((chapter) => chapter.mentions?.length);
  const mention = manuscript.chapters[at].mentions?.[0];
  if (!mention) throw new Error("the base world has no mention");
  const replace = (next: typeof mention | undefined) => ({
    ...manuscript,
    chapters: manuscript.chapters.map((chapter, index) =>
      index === at
        ? { ...chapter, mentions: [...(next ? [next] : []), ...(chapter.mentions ?? []).slice(1)] }
        : chapter,
    ),
  });
  return {
    server: { manuscript, figures: figures.nodes.map((node) => node.id) },
    withFirstMention: { mention, replace },
  };
}
