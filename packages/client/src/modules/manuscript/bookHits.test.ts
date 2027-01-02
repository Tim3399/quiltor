import { describe, expect, it } from "vitest";
import type { FigureNode } from "../story-world";
import { bookHits, chosenReplacements, hitContext, isElementName } from "./bookHits";
import type { EntityMention, Manuscript } from "./model";
import { replaceInManuscript } from "./replace";

const nodes: FigureNode[] = [
  { id: "anna", x: 0, y: 0, name: "Anna", aliases: [{ alias: "Die Kapitänin" }] },
];
const link = (from: number): EntityMention => ({
  id: `m${from}`,
  elementId: "anna",
  from,
  to: from + 4,
  surface: "Anna",
  source: "helper",
  confidence: 1,
});
const book: Manuscript = {
  chapters: [
    {
      id: "c1",
      title: "Eins",
      note: "",
      body: "Tor und Anna am Tor",
      mentions: [link(8)],
      marks: [
        { kind: "bold", from: 0, to: 3 },
        { kind: "italic", from: 13, to: 19 },
      ],
    },
    { id: "c2", title: "Tor", note: "Tor", body: "Nichts" },
    {
      id: "c3",
      title: "Drei",
      note: "",
      inBook: false,
      body: "Anna, Tor!",
      mentions: [link(0)],
      marks: [{ kind: "bold", from: 6, to: 9 }],
    },
  ],
  trash: [
    {
      chapter: { id: "c4", title: "Weg", note: "", body: "Tor" },
      deletedAt: "2026-12-01T00:00:00.000Z",
      originalIndex: 0,
      originalFolderPath: [],
      treeItem: { id: "t4", kind: "chapter", chapterId: "c4", position: 0 },
    },
  ],
};
const all = (list: ReturnType<typeof bookHits>) =>
  new Set(list.flatMap(({ hits }) => hits.map(({ key }) => key)));

describe("the hits of the book", () => {
  it("lists the text of every chapter, not titles, notes or the trash", () => {
    const list = bookHits(book, "Tor", {});
    expect(list.map(({ chapter, setAside, hits }) => [chapter.id, setAside, hits.length])).toEqual([
      ["c1", false, 2],
      ["c3", true, 1],
    ]);
  });

  it("tells linked places from the others", () => {
    const linked = bookHits(book, "a", { matchCase: false }).map(({ hits }) =>
      hits.map((hit) => hit.linked),
    );
    expect(linked).toEqual([
      [true, true, false],
      [true, true],
    ]);
  });

  it("replaces in several chapters and keeps their marks and links in place", () => {
    const list = bookHits(book, "Tor", {});
    const result = replaceInManuscript(book, chosenReplacements(list, all(list)), "Pforte", nodes);
    expect(result).toMatchObject({ replaced: 3, skipped: 0, leftOut: [] });
    const [first, second, third] = result.manuscript.chapters;
    expect(first.body).toBe("Pforte und Anna am Pforte");
    expect(first.marks).toEqual([
      { kind: "bold", from: 0, to: 6 },
      { kind: "italic", from: 16, to: 25 },
    ]);
    expect(first.mentions).toMatchObject([{ elementId: "anna", from: 11, to: 15 }]);
    expect(second).toBe(book.chapters[1]);
    expect(third.body).toBe("Anna, Pforte!");
    expect(third.marks).toEqual([{ kind: "bold", from: 6, to: 12 }]);
    expect(third.mentions).toMatchObject([{ elementId: "anna", from: 0, to: 4 }]);
  });

  it("changes the chosen hits only", () => {
    const places = chosenReplacements(bookHits(book, "Tor", {}), new Set(["c1:16"]));
    const { manuscript } = replaceInManuscript(book, places, "Pforte", nodes);
    expect(manuscript.chapters.map(({ body }) => body)).toEqual([
      "Tor und Anna am Pforte",
      "Nichts",
      "Anna, Tor!",
    ]);
  });

  it("leaves out and names a chapter that has changed or gone since", () => {
    const list = bookHits(book, "Tor", {});
    const [first, second, third] = book.chapters;
    // The hits would still fit: it is the whole text the author has decided on.
    const changed = { ...first, body: `${first.body}.` };
    const places = chosenReplacements(list, all(list));
    expect(
      replaceInManuscript({ ...book, chapters: [changed, second, third] }, places, "Tür", nodes),
    ).toMatchObject({
      manuscript: { chapters: [changed, second, { body: "Anna, Tür!" }] },
      replaced: 1,
      skipped: 0,
      leftOut: ["Eins"],
    });
    const without = { ...book, chapters: [second] };
    const none = replaceInManuscript(without, places, "Tür", nodes);
    expect(none.leftOut).toEqual(["Eins", "Drei"]);
    expect(none.manuscript).toBe(without);
  });
});

describe("the words around a hit", () => {
  const around = (body: string, text: string) => {
    const from = body.indexOf(text);
    return hitContext(body, { from, to: from + text.length, text });
  };

  it("stands on one line and says where it was cut", () => {
    expect(around("Am\n\nTor und", "Tor")).toEqual({ before: "Am ", after: " und" });
    const long = "wort ".repeat(20);
    const { before, after } = around(`${long}Tor ${long}`, "Tor");
    expect(before).toMatch(/^… (wort ){7}$/);
    expect(after).toMatch(/^ (wort ){7,8}…$/);
  });

  it("leaves no half characters where there is no blank to cut at", () => {
    const { before, after } = around(`${"😀".repeat(30)}aTorb${"😀".repeat(30)}`, "Tor");
    expect(before).toBe(`…${"😀".repeat(19)}a`);
    expect(after).toBe(`b${"😀".repeat(19)}…`);
  });
});

it("knows an element by its name and by its other names", () => {
  expect(isElementName(nodes, " anna ")).toBe(true);
  expect(isElementName(nodes, "die Kapitänin")).toBe(true);
  expect(isElementName(nodes, "Ann")).toBe(false);
  expect(isElementName([{ ...nodes[0], name: "" }], "  ")).toBe(false);
});
