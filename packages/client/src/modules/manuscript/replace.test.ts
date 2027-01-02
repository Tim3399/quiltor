import { describe, expect, it } from "vitest";
import type { FigureNode } from "../story-world";
import type { Chapter } from "./model";
import { type ReplaceHit, replaceHits, splitLinkedHits, throughReplacement } from "./replace";
import { textSearchRanges } from "./search";

const nodes: FigureNode[] = [
  { id: "anna", x: 0, y: 0, name: "Anna" },
  { id: "berta", x: 0, y: 0, name: "Berta" },
];
const chapter = (body: string, rest: Partial<Chapter> = {}): Chapter => ({
  id: "c",
  title: "Eins",
  note: "",
  body,
  ...rest,
});
const link = (body: string, elementId: string, surface: string, from = body.indexOf(surface)) => ({
  id: `${elementId}-${from}`,
  elementId,
  from,
  to: from + surface.length,
  surface,
  source: "helper" as const,
  confidence: 1,
});
const hits = (body: string, query: string): ReplaceHit[] =>
  textSearchRanges(body, query, { exact: true }).map(({ from, to }) => ({
    from,
    to,
    text: body.slice(from, to),
  }));

describe("replacing hits in a chapter", () => {
  it("takes the blank along, and a $ as it was typed", () => {
    const body = "Herr Kern und Herr Lau";
    expect(replaceHits(chapter(body), hits(body, "Herr "), "", nodes)).toMatchObject({
      chapter: { body: "Kern und Lau" },
      replaced: 2,
      skipped: 0,
    });
    expect(replaceHits(chapter(body), hits(body, "Herr"), "$&", nodes).chapter.body).toBe(
      "$& Kern und $& Lau",
    );
  });

  it("keeps bold and italic on the replaced words and moves the rest along", () => {
    const body = "Tor und Tor am Hafen";
    const marks = [
      { kind: "bold" as const, from: 0, to: 3 },
      { kind: "italic" as const, from: 9, to: 14 },
      { kind: "bold" as const, from: 15, to: 20 },
    ];
    const { chapter: next } = replaceHits(
      chapter(body, { marks }),
      hits(body, "Tor"),
      "Pforte",
      [],
    );
    expect(next.body).toBe("Pforte und Pforte am Hafen");
    expect(next.marks?.map(({ kind, from, to }) => [kind, next.body.slice(from, to)])).toEqual([
      ["bold", "Pforte"],
      // It began inside the replaced word.
      ["italic", "Pforte am"],
      ["bold", "Hafen"],
    ]);
  });

  it("leaves no mark on words that are gone", () => {
    const body = "Tor steht";
    const marks = [{ kind: "bold" as const, from: 0, to: 3 }];
    expect(replaceHits(chapter(body, { marks }), hits(body, "Tor "), "", []).chapter.marks).toEqual(
      [],
    );
  });

  it("removes the link of replaced words, moves the others and links a new name", () => {
    const body = "Tor. Anna ging. Anna kam.";
    const mentions = [link(body, "anna", "Anna", 5), link(body, "anna", "Anna", 16)];
    const { chapter: next } = replaceHits(
      chapter(body, { mentions }),
      [...hits(body, "Tor"), hits(body, "Anna")[1]],
      "Berta",
      nodes,
    );
    expect(next.body).toBe("Berta. Anna ging. Berta kam.");
    expect(next.mentions?.map(({ elementId, from, to }) => [elementId, from, to])).toEqual([
      ["berta", 0, 5],
      ["anna", 7, 11],
      ["berta", 18, 23],
    ]);
    expect(next.mentions?.[1].id).toBe("anna-5");
  });

  it("skips and counts a hit whose words are no longer there", () => {
    const old = hits("Anna ging. Anna kam.", "Anna");
    const now = chapter("Anna ging fort. Anna kam.");
    const result = replaceHits(now, old, "Berta", nodes);
    expect(result).toMatchObject({ replaced: 1, skipped: 1 });
    expect(result.chapter.body).toBe("Berta ging fort. Anna kam.");
  });

  it("leaves a hit alone that already says the replacement", () => {
    const body = "Tor tor";
    const same = chapter(body);
    const all = textSearchRanges(body, "tor").map((hit) => ({
      ...hit,
      text: body.slice(hit.from, hit.to),
    }));
    expect(replaceHits(same, all, "tor", nodes)).toMatchObject({ replaced: 1, skipped: 0 });
    expect(replaceHits(same, all.slice(1), "tor", nodes).chapter).toBe(same);
  });
});

it("tells the hits that touch a link from the others", () => {
  const body = "Anna, Annas Tor, anna";
  const found = hits(body, "Anna");
  const mentions = [link(body, "anna", "Anna", 0)];
  expect(splitLinkedHits(found, mentions)).toEqual({ linked: [found[0]], free: found.slice(1) });
  expect(splitLinkedHits(found).free).toEqual(found);
});

describe("a position through a replacement", () => {
  const before = "Tor und Tor und Ende";
  const hits = [
    { from: 0, to: 3, text: "Tor" },
    { from: 8, to: 11, text: "Tor" },
  ];
  const after = "Pforte und Pforte und Ende";

  it.each([
    [0, 0],
    [2, 6],
    [3, 6],
    [5, 8],
    [8, 11],
    [11, 17],
    [20, 26],
  ])("%i goes to %i", (position, expected) => {
    expect(throughReplacement(before, after, hits, "Pforte")?.(position)).toBe(expected);
  });

  it.each([
    [0, 0],
    [2, 3],
    [6, 3],
    [8, 5],
    [17, 11],
    [26, 20],
  ])("and back from %i to %i", (position, expected) => {
    expect(throughReplacement(after, before, hits, "Pforte")?.(position)).toBe(expected);
  });

  it("is not known where the texts differ by something else", () => {
    expect(throughReplacement(before, `${after}.`, hits, "Pforte")).toBeNull();
    expect(throughReplacement(before, before, hits, "Tor")).toBeNull();
  });
});
