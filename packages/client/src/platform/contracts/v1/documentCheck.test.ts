import { describe, expect, it } from "vitest";
import { linkedDocuments } from "../../../app/world/linkedDocuments";
import { DEFAULT_BOOK_LAYOUT, type Manuscript } from "../../../modules/manuscript";
import type { FigureState } from "../../../modules/story-world";
import type { StoryboardState } from "../../../modules/storyboard";
import { isDocumentV1, isSameDocumentV1 } from "./documentCheck";
import { encodeManuscriptV1 } from "./manuscript";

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

// T-697: the fields of v3.26.3 and earlier allowed numbers the contract refuses.
describe("a draft whose book layout is outside the contract", () => {
  const draft = (layout: Partial<typeof DEFAULT_BOOK_LAYOUT>): Manuscript => ({
    chapters: [{ id: "chapter-1", title: "Eins", body: "Entwurf", note: "" }],
    bookLayout: { ...DEFAULT_BOOK_LAYOUT, author: "Ada", ...layout },
  });

  it.each([
    [{ widows: 6 }, { widows: 5 }],
    [{ orphans: 0 }, { orphans: 1 }],
    [{ widows: 2.4 }, { widows: 2 }],
    [{ pageWidthMm: 70 }, { pageWidthMm: 80 }],
    [{ marginTopMm: 120 }, { marginTopMm: 100 }],
    [
      { pageWidthMm: 70, marginInnerMm: 60, marginOuterMm: 40 },
      { pageWidthMm: 80, marginInnerMm: 30, marginOuterMm: 20 },
    ],
    // Halved they would be 10.2, 20.1 and 19.7, which leave a hair under 30 mm.
    [
      { pageWidthMm: 80, marginInnerMm: 20.4, marginOuterMm: 40.2, gutterMm: 39.4 },
      { pageWidthMm: 80, marginInnerMm: 10.2, marginOuterMm: 20, gutterMm: 19.7 },
    ],
    // Shares that do not divide are rounded down.
    [
      { pageWidthMm: 80, marginInnerMm: 25, marginOuterMm: 25, gutterMm: 25 },
      { pageWidthMm: 80, marginInnerMm: 16.6, marginOuterMm: 16.6, gutterMm: 16.6 },
    ],
  ])("%o is read as %o, with its text", (outside, inside) => {
    const value = draft(outside);
    expect(isDocumentV1("manuscript", value)).toBe(true);
    const { payload } = encodeManuscriptV1(value, 3);
    expect(payload.bookLayout).toEqual({ ...value.bookLayout, ...inside });
    expect(payload.chapters[0].body).toBe("Entwurf");
    expect(value.bookLayout).toMatchObject(outside);
  });

  it("stays refused where a value is no number at all", () => {
    expect(isDocumentV1("manuscript", draft({ widows: "6" as never }))).toBe(false);
  });

  it("keeps a layout inside the contract as it is", () => {
    const value = draft({ widows: 5, fontSizePt: 6 });
    expect(encodeManuscriptV1(value).payload.bookLayout).toEqual(value.bookLayout);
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
