import { describe, expect, it } from "vitest";
import manuscriptSchema from "../../../../../../contracts/application-api/manuscript/v1.schema.json";
import fixture from "../../../../../../contracts/fixtures/application-api/manuscript/wire.v1.json";
import manifest from "../../../../../../contracts/manifest.json";
import { decodeManuscriptV1, encodeManuscriptV1 } from "./manuscript";

function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function trashOf(value: { payload: unknown }) {
  return (
    value.payload as {
      trash: Array<{
        chapter: { id: string };
        deletedAt: string;
        treeItem: { chapterId: string };
      }>;
    }
  ).trash;
}

describe("manuscript wire v1", () => {
  it("defaults absent inBook to included and rejects non-boolean values", () => {
    const decoded = decodeManuscriptV1(copy(fixture));
    expect(decoded.document.chapters[0].inBook).toBeUndefined();
    const invalid = copy(fixture);
    (invalid.payload.chapters[0] as Record<string, unknown>).inBook = "no";
    expect(() => decodeManuscriptV1(invalid)).toThrow();
  });

  it.each([
    ["", true],
    ["*", true],
    [" * ", true],
    ["*\n", true],
    ["\n*", true],
    ["*\u2028", true],
    ["a\nb", true],
    // On these alone client and server differed before (T-645).
    ["\u0085", true],
    ["\u001c", true],
    ["\u001d", true],
    ["\u001e", true],
    ["\u001f", true],
    ["\ufeff", false],
    ["   ", false],
    ["\n", false],
    [" \r\n ", false],
    ["\u2028", false],
  ])("keeps the JSON Schema aligned with the decoder for the scene symbol %j", (symbol, valid) => {
    const { pattern } = manuscriptSchema.$defs.bookLayout.properties.sceneSymbol;
    const wire = copy(fixture);
    wire.payload.bookLayout.sceneSymbol = symbol;
    expect(new RegExp(pattern, "u").test(symbol)).toBe(valid);
    if (valid) expect(() => decodeManuscriptV1(wire)).not.toThrow();
    else expect(() => decodeManuscriptV1(wire)).toThrow();
  });

  it("round-trips complete trashed chapters and rejects id collisions", () => {
    const wire = copy(fixture);
    const deleted = copy(wire.payload.chapters[0]);
    deleted.id = "chapter-deleted";
    (wire.payload as Record<string, unknown>).trash = [
      {
        chapter: { ...deleted, futureChapter: { kept: true } },
        deletedAt: "2026-09-19T10:00:00.000Z",
        originalFolderPath: [{ id: "part-one", title: "Teil Eins", futureFolder: true }],
        treeItem: {
          id: "tree-deleted",
          kind: "chapter",
          chapterId: "chapter-deleted",
          parentFolderId: "part-one",
          position: 2,
          futurePlacement: true,
        },
      },
    ];
    const decoded = decodeManuscriptV1(wire);
    expect(decoded.document.trash?.[0]).toMatchObject({
      chapter: { id: "chapter-deleted", futureChapter: { kept: true } },
      treeItem: { futurePlacement: true },
    });
    expect(encodeManuscriptV1(decoded.document).payload.trash).toEqual(trashOf(wire));

    const collision = copy(wire);
    trashOf(collision)[0].chapter.id = collision.payload.chapters[0].id;
    trashOf(collision)[0].treeItem.chapterId = collision.payload.chapters[0].id;
    expect(() => decodeManuscriptV1(collision)).toThrow();
    const malformed = copy(wire);
    trashOf(malformed)[0].deletedAt = "gestern";
    expect(() => decodeManuscriptV1(malformed)).toThrow();
  });

  it("keeps the writing goals, and refuses more writing days than a document holds (T-204)", () => {
    const wire = copy(fixture);
    const { payload } = encodeManuscriptV1(decodeManuscriptV1(wire).document);
    expect(payload.chapters[0].wordTarget).toBe(2000);
    expect(payload.writingGoal).toEqual(fixture.payload.writingGoal);
    expect(payload.writingDays).toEqual(fixture.payload.writingDays);
    const days = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, day) => [
          new Date(Date.UTC(2020, 0, 1 + day)).toISOString().slice(0, 10),
          1,
        ]),
      );
    const holding = (count: number) => ({
      ...wire,
      payload: { ...wire.payload, writingDays: days(count) },
    });
    expect(() => decodeManuscriptV1(holding(4000))).not.toThrow();
    expect(() => decodeManuscriptV1(holding(4001))).toThrow();
  });

  it("keeps the writing garden, and refuses more of it than a document holds (T-489)", () => {
    const wire = copy(fixture);
    const { payload } = encodeManuscriptV1(decodeManuscriptV1(wire).document);
    expect(payload.writingGarden).toEqual(fixture.payload.writingGarden);
    const days = (count: number) =>
      Array.from({ length: count }, (_, day) =>
        new Date(Date.UTC(2020, 0, 1 + day)).toISOString().slice(0, 10),
      );
    const holding = (minimums: number, kept: number) => () =>
      decodeManuscriptV1({
        ...wire,
        payload: {
          ...wire.payload,
          writingGarden: {
            minimums: days(minimums).map((from) => ({ from, words: 1 })),
            keptDays: days(kept),
          },
        },
      });
    expect(holding(200, 4000)).not.toThrow();
    expect(holding(201, 0)).toThrow();
    expect(holding(0, 4001)).toThrow();
  });

  it("consumes the registered fixture and round-trips extensions", () => {
    const contract = manifest.contracts.find(
      (item) => item.name === "application.manuscript-wire" && item.version === 1,
    );
    expect(contract?.fixtures[0]?.path).toBe("fixtures/application-api/manuscript/wire.v1.json");

    const decoded = decodeManuscriptV1(fixture);
    expect(decoded.revision).toBe(7);
    expect(decoded.document.extension).toEqual({ source: "contract-fixture" });
    expect(decoded.document.chapters[0].storyTime).toEqual({
      startMomentId: "arrival",
      endMomentId: "departure",
      extensionLabel: "The nested record also preserves extensions.",
    });
    expect(
      JSON.parse(JSON.stringify(encodeManuscriptV1(decoded.document, decoded.revision))),
    ).toEqual(fixture);
  });

  it("preserves validated import provenance through an ordinary manuscript edit", () => {
    const wire = copy(fixture);
    (wire.payload as Record<string, unknown>).importSource = {
      version: 1,
      fileName: "Entwurf.docx",
      format: "docx",
      sourceSha256: "a".repeat(64),
      importedAt: "2026-10-02T14:30:00Z",
      counts: {
        sourceWords: 12,
        sourceParagraphs: 4,
        importedWords: 12,
        importedParagraphs: 4,
        futureCount: 3,
      },
      warnings: [{ code: "comments", count: 2, futureWarning: true }],
      futureSource: { kept: true },
    };

    const decoded = decodeManuscriptV1(wire);
    decoded.document.chapters[0].body += " Weiter.";
    const encoded = encodeManuscriptV1(decoded.document, decoded.revision);

    expect(encoded.payload.importSource).toEqual(
      (wire.payload as unknown as { importSource: unknown }).importSource,
    );
    if (!decoded.document.importSource) throw new Error("import provenance missing");
    decoded.document.importSource.counts.sourceWords = 99;
    expect(encoded.payload.importSource?.counts.sourceWords).toBe(12);
  });

  it("rejects malformed import provenance while keeping it optional", () => {
    const without = copy(fixture);
    expect(decodeManuscriptV1(without).document.importSource).toBeUndefined();

    for (const candidate of [
      { version: 3 },
      { version: 1, format: "markdown" },
      { version: 1, sourceSha256: "short" },
      { version: 1, importedAt: "yesterday" },
      { version: 1, importedAt: "2026-02-30T14:30:00Z" },
      { version: 1, importedAt: "2026-99-02T14:30:00Z" },
      { version: 1, fileName: "   " },
    ]) {
      const wire = copy(fixture);
      (wire.payload as Record<string, unknown>).importSource = Object.assign(
        {
          version: 1,
          fileName: "Entwurf.docx",
          format: "docx",
          sourceSha256: "a".repeat(64),
          importedAt: "2026-10-02T14:30:00Z",
          counts: {
            sourceWords: 12,
            sourceParagraphs: 4,
            importedWords: 12,
            importedParagraphs: 4,
          },
          warnings: [],
        },
        candidate,
      );
      expect(() => decodeManuscriptV1(wire)).toThrow();
    }
  });

  it.each([
    ["docx", "Entwurf.docx"],
    ["markdown", "Entwurf.md"],
    ["txt", "Entwurf.txt"],
  ])("round-trips version 2 %s import provenance", (format, fileName) => {
    const wire = copy(fixture);
    (wire.payload as Record<string, unknown>).importSource = {
      version: 2,
      fileName,
      format,
      sourceSha256: "b".repeat(64),
      importedAt: "2026-10-03T08:15:00.123456Z",
      counts: {
        sourceWords: 12,
        sourceParagraphs: 4,
        importedWords: 12,
        importedParagraphs: 4,
      },
      warnings: [],
    };

    const decoded = decodeManuscriptV1(wire);
    expect(encodeManuscriptV1(decoded.document, decoded.revision).payload.importSource).toEqual(
      (wire.payload as unknown as { importSource: unknown }).importSource,
    );
  });

  it("isolates nested story-time records and validates their identifiers", () => {
    const source = copy(fixture);
    const decoded = decodeManuscriptV1(source);
    const storyTime = decoded.document.chapters[0].storyTime;
    expect(storyTime).toBeDefined();
    if (!storyTime) return;
    storyTime.startMomentId = "changed-after-decode";
    expect(source.payload.chapters[0].storyTime.startMomentId).toBe("arrival");

    const encoded = encodeManuscriptV1(decoded.document, decoded.revision);
    storyTime.startMomentId = "changed-after-encode";
    expect(encoded.payload.chapters[0].storyTime?.startMomentId).toBe("changed-after-decode");

    const whitespace = copy(fixture);
    whitespace.payload.chapters[0].storyTime.startMomentId = " arrival";
    expect(() => decodeManuscriptV1(whitespace)).toThrow();

    const sameMomentRange = copy(fixture);
    sameMomentRange.payload.chapters[0].storyTime.endMomentId = "arrival";
    expect(() => decodeManuscriptV1(sameMomentRange)).toThrow();
  });

  it("round-trips stable note targets and rejects malformed UTF-16 note ranges", () => {
    const source = copy(fixture);
    const decoded = decodeManuscriptV1(source);
    const reference = decoded.document.chapters[0].noteReferences?.[0];
    expect(reference?.target).toEqual({ kind: "entity", id: "mara" });
    if (!reference) return;
    reference.target.id = "changed-after-decode";
    expect(source.payload.chapters[0].noteReferences[0].target.id).toBe("mara");

    const encoded = encodeManuscriptV1(decoded.document, decoded.revision);
    reference.target.id = "changed-after-encode";
    expect(encoded.payload.chapters[0].noteReferences?.[0].target.id).toBe("changed-after-decode");

    const wrongSurface = copy(fixture);
    wrongSurface.payload.chapters[0].noteReferences[0].surface = "Unruhig";
    expect(() => decodeManuscriptV1(wrongSurface)).toThrow();

    const unknownTarget = copy(fixture);
    (unknownTarget.payload.chapters[0].noteReferences[0].target as Record<string, unknown>).kind =
      "relationship";
    expect(() => decodeManuscriptV1(unknownTarget)).toThrow();

    const astralBoundary = copy(fixture);
    astralBoundary.payload.chapters[0].note = "😀 Mara";
    astralBoundary.payload.chapters[0].noteReferences = [
      {
        id: "split-astral",
        target: { kind: "entity", id: "mara" },
        from: 1,
        to: 2,
        surface: "😀",
      },
    ];
    expect(() => decodeManuscriptV1(astralBoundary)).toThrow();

    const overlapping = copy(fixture);
    overlapping.payload.chapters[0].noteReferences.push({
      id: "overlap",
      target: { kind: "place", id: "archive" },
      from: 8,
      to: 15,
      surface: "he nur ",
    });
    expect(() => decodeManuscriptV1(overlapping)).toThrow();
  });

  it("refuses a marked name over another, and a mark over one of its own kind", () => {
    const wire = copy(fixture);
    const [chapter] = wire.payload.chapters;
    const named = (id: string, from: number, to: number) => ({
      ...chapter.mentions[0],
      id,
      from,
      to,
      surface: chapter.body.slice(from, to),
    });
    chapter.mentions = [named("second", 4, 11), named("first", 0, 4)];
    chapter.marks = [
      { from: 5, to: 12, kind: "italic" },
      { from: 0, to: 5, kind: "italic" },
      { from: 0, to: 12, kind: "bold" },
    ];
    expect(() => decodeManuscriptV1(wire)).not.toThrow();

    const names = copy(wire);
    names.payload.chapters[0].mentions = [named("second", 3, 11), named("first", 0, 4)];
    expect(() => decodeManuscriptV1(names)).toThrow("mentions");

    const marks = copy(wire);
    marks.payload.chapters[0].marks[1].to = 6;
    expect(() => decodeManuscriptV1(marks)).toThrow("marks");
  });

  it("refuses folders that lie in each other", () => {
    const wire = copy(fixture);
    const { folders, items } = wire.payload.structure;
    folders.push({ id: "part-two", title: "Teil II" });
    const second = {
      id: "tree-part-two",
      kind: "folder",
      folderId: "part-two",
      parentFolderId: "part-one",
      position: 1,
    };
    wire.payload.structure.items = [...items, second] as typeof items;
    expect(() => decodeManuscriptV1(wire)).not.toThrow();

    (items[0] as { parentFolderId?: string }).parentFolderId = "part-two";
    expect(() => decodeManuscriptV1(wire)).toThrow("structure.items");
  });

  it("round-trips detached note formatting and rejects malformed heading ranges", () => {
    const source = copy(fixture);
    const decoded = decodeManuscriptV1(source);
    expect(decoded.document.chapters[0].noteMarks).toEqual([
      { from: 0, to: 24, kind: "heading", level: 2 },
      { from: 4, to: 10, kind: "bold" },
    ]);
    const first = decoded.document.chapters[0].noteMarks?.[0];
    if (first?.kind !== "heading") throw new Error("heading fixture missing");
    first.level = 3;
    expect(source.payload.chapters[0].noteMarks[0].level).toBe(2);
    const encoded = encodeManuscriptV1(decoded.document, decoded.revision);
    first.level = 1;
    expect(encoded.payload.chapters[0].noteMarks?.[0]).toMatchObject({ level: 3 });

    const invalidLevel = copy(fixture);
    invalidLevel.payload.chapters[0].noteMarks[0].level = 4;
    expect(() => decodeManuscriptV1(invalidLevel)).toThrow();

    const multiLine = copy(fixture);
    multiLine.payload.chapters[0].note = "Erste\nZweite";
    multiLine.payload.chapters[0].noteReferences = [];
    multiLine.payload.chapters[0].noteMarks = [{ from: 0, to: 12, kind: "heading", level: 1 }];
    expect(() => decodeManuscriptV1(multiLine)).toThrow();

    const astralBoundary = copy(fixture);
    astralBoundary.payload.chapters[0].note = "😀 Mara";
    astralBoundary.payload.chapters[0].noteReferences = [];
    astralBoundary.payload.chapters[0].noteMarks = [{ from: 1, to: 2, kind: "bold" }];
    expect(() => decodeManuscriptV1(astralBoundary)).toThrow();

    const overlapping = copy(fixture);
    overlapping.payload.chapters[0].noteMarks = [
      { from: 0, to: 8, kind: "italic" },
      { from: 4, to: 12, kind: "italic" },
    ];
    expect(() => decodeManuscriptV1(overlapping)).toThrow();
  });

  it("canonicalizes unsorted note formatting without mutating the source", () => {
    const source = copy(fixture);
    source.payload.chapters[0].noteMarks.reverse();

    const decoded = decodeManuscriptV1(source);

    expect(decoded.document.chapters[0].noteMarks).toEqual([
      { from: 0, to: 24, kind: "heading", level: 2 },
      { from: 4, to: 10, kind: "bold" },
    ]);
    expect(source.payload.chapters[0].noteMarks[0]).toEqual({
      from: 4,
      to: 10,
      kind: "bold",
    });
    expect(encodeManuscriptV1(decoded.document).payload.chapters[0].noteMarks).toEqual(
      decoded.document.chapters[0].noteMarks,
    );
  });

  it("preserves forward-compatible note-mark extensions through the wire round trip", () => {
    const source = copy(fixture);
    Object.assign(source.payload.chapters[0].noteMarks[1], {
      extensionRenderer: "future-emphasis",
    });

    const decoded = decodeManuscriptV1(source);
    expect(decoded.document.chapters[0].noteMarks?.[1]).toMatchObject({
      kind: "bold",
      extensionRenderer: "future-emphasis",
    });
    expect(encodeManuscriptV1(decoded.document).payload.chapters[0].noteMarks?.[1]).toMatchObject({
      kind: "bold",
      extensionRenderer: "future-emphasis",
    });
  });

  it("rejects malformed or unversioned envelopes instead of casting them", () => {
    const wrongVersion = copy(fixture) as Record<string, unknown>;
    wrongVersion.version = 2;
    const extraEnvelopeField = copy(fixture) as Record<string, unknown>;
    extraEnvelopeField.worldId = "routing-leak";
    const invalidPayload = copy(fixture);
    invalidPayload.payload.chapters[0].mentions[0].to = 999;

    expect(() => decodeManuscriptV1(wrongVersion)).toThrow();
    expect(() => decodeManuscriptV1(extraEnvelopeField)).toThrow();
    expect(() => decodeManuscriptV1(invalidPayload)).toThrow();
  });

  it("accepts only JavaScript-safe non-negative revisions", () => {
    const largestSafe = copy(fixture);
    largestSafe.revision = Number.MAX_SAFE_INTEGER;
    expect(decodeManuscriptV1(largestSafe).revision).toBe(Number.MAX_SAFE_INTEGER);

    for (const revision of [-1, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY]) {
      const candidate = copy(fixture);
      candidate.revision = revision;
      expect(() => decodeManuscriptV1(candidate)).toThrow();
    }
  });
});

describe("manuscript wire v1 book layout", () => {
  it("round-trips settings and isolates them from source and encoded values", () => {
    const source = copy(fixture);
    const decoded = decodeManuscriptV1(source);
    expect(decoded.document.bookLayout).toMatchObject({
      preset: "quiltor-novel",
      pageWidthMm: 152.4,
      sceneSymbol: "⁂",
    });
    if (!decoded.document.bookLayout) throw new Error("book-layout fixture missing");
    decoded.document.bookLayout.author = "Changed after decode";
    expect(source.payload.bookLayout.author).toBe("Mara Beispiel");

    const encoded = encodeManuscriptV1(decoded.document, decoded.revision);
    decoded.document.bookLayout.author = "Changed after encode";
    expect(encoded.payload.bookLayout?.author).toBe("Changed after decode");
    expect(encoded.payload.bookLayout?.extensionTypography).toEqual({ kept: true });
  });

  it("keeps old manuscripts without settings readable", () => {
    const wire = copy(fixture);
    delete (wire.payload as Record<string, unknown>).bookLayout;
    expect(decodeManuscriptV1(wire).document.bookLayout).toBeUndefined();
  });

  it("rejects invalid field types, enums, ranges, and unusable page areas", () => {
    const invalid: unknown[] = [];
    for (const [key, value] of [
      ["mirrorMargins", "yes"],
      ["pageFormat", "letter"],
      ["pageFormat", []],
      ["fontSizePt", 5],
      ["widows", 2.5],
      ["sceneSymbol", "   "],
    ] as const) {
      const wire = copy(fixture);
      (wire.payload.bookLayout as Record<string, unknown>)[key] = value;
      invalid.push(wire);
    }
    const narrow = copy(fixture);
    Object.assign(narrow.payload.bookLayout, {
      pageWidthMm: 80,
      marginInnerMm: 25,
      marginOuterMm: 25,
      gutterMm: 1,
    });
    invalid.push(narrow);
    const short = copy(fixture);
    Object.assign(short.payload.bookLayout, {
      pageHeightMm: 80,
      marginTopMm: 26,
      marginBottomMm: 25,
    });
    invalid.push(short);

    for (const wire of invalid) expect(() => decodeManuscriptV1(wire)).toThrow();
  });
});

describe("manuscript wire v1 and hidden elements", () => {
  it("carries the insert panel's selection across the wire", () => {
    const wire = copy(fixture);
    (wire.payload as Record<string, unknown>).hiddenElements = ["mara", "archiv"];

    expect(decodeManuscriptV1(wire).document.hiddenElements).toEqual(["mara", "archiv"]);
  });

  it("rejects anything that is not a list of ids", () => {
    const wire = copy(fixture);
    (wire.payload as Record<string, unknown>).hiddenElements = [42];

    expect(() => decodeManuscriptV1(wire)).toThrow();
  });

  it("stays valid without it -- older documents do not know the field", () => {
    expect(decodeManuscriptV1(copy(fixture)).document.hiddenElements).toBeUndefined();
  });
});

describe("manuscript wire v1 and the German field names it used to have", () => {
  /*
   * Until v3.16 the two lists were called `zeichenAktiv` and `elementeVerborgen`. They are
   * gone, and not merely unused: the world database renames them once when it migrates, so
   * nothing on disk carries them any more. A payload that still does is a payload from
   * somewhere else, and the wire refuses it rather than guessing.
   */
  it("does not map an old key onto the new one", () => {
    const wire = copy(fixture);
    const payload = wire.payload as Record<string, unknown>;
    delete payload.activeSymbols;
    payload.zeichenAktiv = ["„"];

    expect(decodeManuscriptV1(wire).document).not.toHaveProperty("activeSymbols");
  });
});
