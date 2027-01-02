import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import manuscriptFixture from "../../../../../contracts/fixtures/application-api/manuscript/wire.v1.json";
import manuscriptExportFixture from "../../../../../contracts/fixtures/application-api/manuscript-export/preview.v1.json";
import revisionsFixture from "../../../../../contracts/fixtures/application-api/revisions/stored.v1.json";
import storyWorldFixture from "../../../../../contracts/fixtures/application-api/story-world/wire.v1.json";
import storyboardsFixture from "../../../../../contracts/fixtures/application-api/storyboards/wire.v1.json";
import revisionConflict from "../../../../../contracts/fixtures/application-api/structured-error/revision-conflict.v1.json";
import { DEFAULT_BOOK_LAYOUT } from "../../modules/manuscript";
import { deferred } from "../../test/deferred";
import { response } from "../../test/response";
import type {
  ApplicationGateway,
  ManuscriptDocxPreview,
  ManuscriptEpubPreview,
} from "../application";
import {
  BOOK_PDF_TIMEOUT_CODE,
  NetworkFailure,
  SAVE_INVALID_CODE,
  SAVE_TIMEOUT_CODE,
} from "../application";
import { createPlatformGateway } from "../createPlatformGateway";
import { whileExporting } from "../exportClock";
import { createHttpApplicationGateway } from ".";
import {
  BOOK_PDF_TIMEOUT_MS,
  MANUSCRIPT_SAVE_TIMEOUT_MS,
  SAVE_CLARIFY_TIMEOUT_MS,
} from "./documents";

const WORLD_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const docxPreview: ManuscriptDocxPreview = {
  preset: "editor",
  revision: 7,
  sourceSha256: "a".repeat(64),
  fileName: "Quiltor-Manuskript.docx",
  chapters: [{ id: "chapter-1", title: "Ankunft", words: 3, excerpt: "Mara wartet am Hafen." }],
  counts: {
    manuscriptChapters: 2,
    manuscriptWords: 5,
    exportedChapters: 1,
    exportedWords: 3,
  },
  warnings: [{ code: "excluded_chapters", count: 1 }],
};
const epubPreview: ManuscriptEpubPreview = {
  ...docxPreview,
  preset: "epub",
  fileName: "Quiltor-Manuskript.epub",
  metadata: { title: "Hafenlicht", author: "Mara Beispiel", language: "de-DE" },
};
let application: ApplicationGateway;

function envelopeWithoutRevision(): Record<string, unknown> {
  const envelope = JSON.parse(JSON.stringify(manuscriptFixture)) as Record<string, unknown>;
  delete envelope.revision;
  return envelope;
}

function manuscriptAtRevision(revision: number): Record<string, unknown> {
  return { ...JSON.parse(JSON.stringify(manuscriptFixture)), revision } as Record<string, unknown>;
}

beforeEach(() => {
  application = createHttpApplicationGateway(createPlatformGateway());
  application.worlds.select(WORLD_ID);
});

afterEach(() => vi.unstubAllGlobals());

describe("document HTTP v1 boundary", () => {
  it("reads the three stored revisions of the world in one question", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(revisionsFixture));
    vi.stubGlobal("fetch", fetchMock);
    await expect(application.documents.storedRevisions()).resolves.toEqual(
      revisionsFixture.revisions,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][0]).toBe(`/api/revisions?world=${WORLD_ID}`);
  });

  it.each([
    ["no revisions", { ok: true }],
    ["a family missing", { ok: true, revisions: { manuscript: 1, figures: 1 } }],
    [
      "a revision that is no count",
      { ok: true, revisions: { ...revisionsFixture.revisions, figures: "1" } },
    ],
    ["no confirmation", { revisions: revisionsFixture.revisions }],
  ])("refuses stored revisions with %s", async (_, body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(body)));
    await expect(application.documents.storedRevisions()).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("previews, renders, and saves a reviewed manuscript EPUB", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ ok: true, preview: epubPreview }))
      .mockResolvedValueOnce(
        new Response("epub-data", {
          status: 200,
          headers: { "Content-Type": "application/epub+zip" },
        }),
      );
    const save = vi.fn().mockResolvedValue({ status: "saved" });
    application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
    application.worlds.select(WORLD_ID);
    vi.stubGlobal("fetch", fetchMock);

    const reviewed = await application.documents.previewManuscriptExport("epub");
    const blob = await application.documents.renderManuscriptExport(reviewed.preview, [
      "excluded_chapters",
    ]);
    await expect(
      application.documents.saveManuscriptExport(blob, reviewed.preview.fileName),
    ).resolves.toBe("saved");

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ preset: "epub" });
    expect(fetchMock.mock.calls[1][0]).toBe(`/api/manuscript-export/epub?world=${WORLD_ID}`);
    expect(fetchMock.mock.calls[1][1].headers).toEqual({
      "Content-Type": "application/json",
      Accept: "application/epub+zip",
    });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      preset: "epub",
      revision: 7,
      sourceSha256: "a".repeat(64),
      acknowledgedWarnings: ["excluded_chapters"],
    });
    expect(await blob.text()).toBe("epub-data");
    expect(save).toHaveBeenCalledWith("Quiltor-Manuskript.epub", blob);
  });

  it.each([
    ["wrong preset", { preset: "editor" }],
    ["wrong filename", { fileName: "unsafe.epub" }],
    ["missing metadata", { metadata: undefined }],
    ["blank title", { metadata: { ...epubPreview.metadata, title: " " } }],
    ["overlong author", { metadata: { ...epubPreview.metadata, author: "Ä".repeat(1001) } }],
    ["invalid language", { metadata: { ...epubPreview.metadata, language: "de_Deutsch" } }],
  ])("rejects an EPUB preview with %s", async (_name, change) => {
    const changed = { ...epubPreview, ...change } as Record<string, unknown>;
    if ("metadata" in change && change.metadata === undefined) delete changed.metadata;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ ok: true, preview: changed })));

    await expect(application.documents.previewManuscriptExport("epub")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("rejects an EPUB download with the wrong MIME type", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(new Response("data", { headers: { "Content-Type": "text/plain" } })),
    );

    await expect(
      application.documents.renderManuscriptExport(epubPreview, ["excluded_chapters"]),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("previews, renders, and saves a reviewed manuscript DOCX", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ ok: true, preview: docxPreview }))
      .mockResolvedValueOnce(
        new Response("docx-data", {
          status: 200,
          headers: {
            "Content-Type":
              "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          },
        }),
      );
    const save = vi.fn().mockResolvedValue({ status: "saved" });
    application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
    application.worlds.select(WORLD_ID);
    vi.stubGlobal("fetch", fetchMock);

    const reviewed = await application.documents.previewManuscriptDocx("editor");
    const blob = await application.documents.renderManuscriptDocx(reviewed.preview, [
      "excluded_chapters",
    ]);
    await expect(
      application.documents.saveManuscriptDocx(blob, reviewed.preview.fileName),
    ).resolves.toBe("saved");

    expect(fetchMock.mock.calls[0][0]).toBe(`/api/manuscript-export/preview?world=${WORLD_ID}`);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ preset: "editor" });
    expect(fetchMock.mock.calls[1][0]).toBe(`/api/manuscript-export/docx?world=${WORLD_ID}`);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({
      preset: "editor",
      revision: 7,
      sourceSha256: "a".repeat(64),
      acknowledgedWarnings: ["excluded_chapters"],
    });
    expect(await blob.text()).toBe("docx-data");
    expect(save).toHaveBeenCalledWith("Quiltor-Manuskript.docx", blob);
  });

  it("accepts the registered preview fixture and preserves an empty chapter title", async () => {
    const fixture = structuredClone(manuscriptExportFixture);
    fixture.preview.chapters[0].title = "";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(fixture)));

    await expect(application.documents.previewManuscriptDocx("editor")).resolves.toMatchObject({
      preview: { chapters: [{ title: "" }] },
    });
  });

  it("takes a standard-page preview only under its own file name", async () => {
    const preview = { ...docxPreview, preset: "normseite", fileName: "Quiltor-Normseite.docx" };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ ok: true, preview }))
      .mockResolvedValueOnce(
        response({ ok: true, preview: { ...preview, fileName: docxPreview.fileName } }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(application.documents.previewManuscriptDocx("normseite")).resolves.toMatchObject({
      preview: { fileName: "Quiltor-Normseite.docx" },
    });
    await expect(application.documents.previewManuscriptDocx("normseite")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("keeps a cancelled native file picker neutral", async () => {
    const save = vi.fn().mockResolvedValue({ status: "cancelled" });
    application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));

    await expect(
      application.documents.saveManuscriptDocx(new Blob(["docx"]), "Quiltor-Manuskript.docx"),
    ).resolves.toBe("cancelled");
  });

  it.each([
    ["wrong exported chapter count", { counts: { ...docxPreview.counts, exportedChapters: 2 } }],
    ["wrong exported word count", { counts: { ...docxPreview.counts, exportedWords: 4 } }],
    ["unknown warning", { warnings: [{ code: "layout", count: 1 }] }],
    ["wrong filename", { fileName: "unsafe.docx" }],
  ])("rejects a malformed DOCX preview with %s", async (_name, change) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ ok: true, preview: { ...docxPreview, ...change } })),
    );

    await expect(application.documents.previewManuscriptDocx("editor")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it.each([
    ["an extra envelope property", { ...manuscriptExportFixture, extra: true }],
    [
      "an extra preview property",
      {
        ...manuscriptExportFixture,
        preview: { ...manuscriptExportFixture.preview, extra: true },
      },
    ],
    [
      "EPUB metadata on a DOCX preview",
      {
        ...manuscriptExportFixture,
        preview: {
          ...manuscriptExportFixture.preview,
          metadata: { title: "Manuskript", author: "", language: "de" },
        },
      },
    ],
    [
      "an extra chapter property",
      {
        ...manuscriptExportFixture,
        preview: {
          ...manuscriptExportFixture.preview,
          chapters: [{ ...manuscriptExportFixture.preview.chapters[0], extra: true }],
        },
      },
    ],
    [
      "an overlong Unicode chapter id",
      {
        ...manuscriptExportFixture,
        preview: {
          ...manuscriptExportFixture.preview,
          chapters: [{ ...manuscriptExportFixture.preview.chapters[0], id: "🧵".repeat(201) }],
        },
      },
    ],
    [
      "an overlong Unicode title",
      {
        ...manuscriptExportFixture,
        preview: {
          ...manuscriptExportFixture.preview,
          chapters: [{ ...manuscriptExportFixture.preview.chapters[0], title: "Ä".repeat(1001) }],
        },
      },
    ],
    [
      "an overlong Unicode excerpt",
      {
        ...manuscriptExportFixture,
        preview: {
          ...manuscriptExportFixture.preview,
          chapters: [{ ...manuscriptExportFixture.preview.chapters[0], excerpt: "🌊".repeat(281) }],
        },
      },
    ],
    [
      "an extra counts property",
      {
        ...manuscriptExportFixture,
        preview: {
          ...manuscriptExportFixture.preview,
          counts: { ...manuscriptExportFixture.preview.counts, extra: 0 },
        },
      },
    ],
    [
      "an extra warning property",
      {
        ...manuscriptExportFixture,
        preview: {
          ...manuscriptExportFixture.preview,
          warnings: [{ ...manuscriptExportFixture.preview.warnings[0], extra: true }],
        },
      },
    ],
  ])("rejects a strict-contract preview with %s", async (_name, body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(body)));

    await expect(application.documents.previewManuscriptDocx("editor")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("rejects an unsafe aggregate chapter word count", async () => {
    const chapters = [
      { id: "one", title: "", words: Number.MAX_SAFE_INTEGER, excerpt: "" },
      { id: "two", title: "", words: 1, excerpt: "" },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          ok: true,
          preview: {
            ...docxPreview,
            chapters,
            counts: {
              manuscriptChapters: 2,
              manuscriptWords: Number.MAX_SAFE_INTEGER,
              exportedChapters: 2,
              exportedWords: Number.MAX_SAFE_INTEGER,
            },
          },
        }),
      ),
    );

    await expect(application.documents.previewManuscriptDocx("editor")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("rejects more than 10,000 exported chapters", async () => {
    const chapters = Array.from({ length: 10_001 }, (_, index) => ({
      id: `chapter-${index}`,
      title: "",
      words: 0,
      excerpt: "",
    }));
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          ok: true,
          preview: {
            ...docxPreview,
            chapters,
            counts: {
              manuscriptChapters: chapters.length,
              manuscriptWords: 0,
              exportedChapters: chapters.length,
              exportedWords: 0,
            },
            warnings: [],
          },
        }),
      ),
    );

    await expect(application.documents.previewManuscriptDocx("editor")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it.each([
    ["wrong MIME", new Response("data", { headers: { "Content-Type": "text/plain" } })],
    [
      "empty body",
      new Response("", {
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
      }),
    ],
  ])("rejects a DOCX download with %s", async (_name, rendered) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(rendered));
    await expect(
      application.documents.renderManuscriptDocx(docxPreview, ["excluded_chapters"]),
    ).rejects.toMatchObject({ code: "invalid_response" });
  });

  it.each([
    [
      "de",
      ["Quiltor-Manuskript.docx", "Quiltor-Normseite.docx", "Quiltor-Manuskript.epub"],
      "Quiltor-Buchfassung-",
    ],
    [
      "en",
      ["Quiltor-Manuscript.docx", "Quiltor-Standard-Page.docx", "Quiltor-Manuscript.epub"],
      "Quiltor-Book-",
    ],
  ])("names the saved files in the interface language %s (T-299)", async (locale, names, book) => {
    localStorage.setItem("quiltor-interface-language", locale);
    try {
      const save = vi.fn().mockResolvedValue({ status: "saved" });
      application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
      const { documents } = application;
      const blob = new Blob(["file"]);
      await documents.saveManuscriptDocx(blob, "Quiltor-Manuskript.docx");
      await documents.saveManuscriptDocx(blob, "Quiltor-Normseite.docx");
      await documents.saveManuscriptExport(blob, "Quiltor-Manuskript.epub");
      await documents.saveBookPdf(blob);
      const saved = save.mock.calls.map(([name]) => name);
      expect(saved.slice(0, 3)).toEqual(names);
      expect(saved[3]).toMatch(new RegExp(`^${book}[0-9-]{10}\\.pdf$`));
    } finally {
      localStorage.removeItem("quiltor-interface-language");
    }
  });

  it("renders and saves a book PDF as separate operations", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response("pdf-data", { status: 200, headers: { "Content-Type": "application/pdf" } }),
      );
    const save = vi.fn().mockResolvedValue({ status: "saved" });
    application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
    application.worlds.select(WORLD_ID);
    vi.stubGlobal("fetch", fetchMock);

    const rendered = await application.documents.renderBookPdf();
    expect(await rendered.text()).toBe("pdf-data");
    expect(save).not.toHaveBeenCalled();

    await application.documents.saveBookPdf(rendered);
    expect(save).toHaveBeenCalledWith(
      expect.stringMatching(/^Quiltor-Buchfassung-.*\.pdf$/),
      rendered,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps render and save failures attributable to their operation", async () => {
    const save = vi.fn().mockResolvedValue({ status: "failed", error: "disk full" });
    application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
    application.worlds.select(WORLD_ID);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: false, error: { code: "pdf.unavailable" } }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          }),
        )
        .mockResolvedValueOnce(
          new Response("pdf", {
            status: 200,
            headers: { "Content-Type": "application/pdf" },
          }),
        ),
    );

    await expect(application.documents.renderBookPdf()).rejects.toMatchObject({
      code: "pdf.unavailable",
    });
    const rendered = await application.documents.renderBookPdf();
    await expect(application.documents.saveBookPdf(rendered)).rejects.toThrow("disk full");
  });

  it("names a desktop save failure by its code", async () => {
    const save = vi.fn().mockResolvedValue({ status: "failed", code: "file.dialog_failed" });
    application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
    application.worlds.select(WORLD_ID);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response("pdf", { status: 200, headers: { "Content-Type": "application/pdf" } }),
        ),
    );
    const rendered = await application.documents.renderBookPdf();
    await expect(application.documents.saveBookPdf(rendered)).rejects.toThrow(
      "Der Speichern-Dialog ließ sich nicht öffnen.",
    );
  });

  it("keeps the export sentence for a book PDF save code it has no words for", async () => {
    const save = vi.fn().mockResolvedValue({ status: "failed", code: "file.decode_failed" });
    application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
    await expect(application.documents.saveBookPdf(new Blob(["pdf"]))).rejects.toThrow(
      "Der Export konnte nicht gespeichert werden.",
    );
  });

  it("names a failed manuscript export save by its code", async () => {
    const save = vi.fn().mockResolvedValue({ status: "failed", code: "native_bridge.not_ready" });
    application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
    await expect(
      application.documents.saveManuscriptExport(new Blob(["docx"]), "Quiltor-Manuskript.docx"),
    ).rejects.toThrow("Die Desktop-App ist noch nicht bereit.");
  });

  it("keeps the export sentence for a manuscript save code it has no words for", async () => {
    const save = vi.fn().mockResolvedValue({ status: "failed", code: "file.decode_failed" });
    application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
    await expect(
      application.documents.saveManuscriptExport(new Blob(["docx"]), "Quiltor-Manuskript.docx"),
    ).rejects.toThrow("Der Export konnte nicht gespeichert werden.");
  });

  it("keeps bookPdf as a render-then-save compatibility wrapper", async () => {
    const save = vi.fn().mockResolvedValue({ status: "saved" });
    application = createHttpApplicationGateway(createPlatformGateway({ files: { save } }));
    application.worlds.select(WORLD_ID);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("pdf", {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
      ),
    );

    await application.documents.bookPdf();

    expect(save).toHaveBeenCalledOnce();
  });

  it("stops waiting for a book PDF that never arrives and says it timed out", async () => {
    vi.useFakeTimers();
    try {
      // A proxy that never answers: the request only ends when it is aborted.
      const fetchMock = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const rendering = application.documents.renderBookPdf();
      const outcome = expect(rendering).rejects.toMatchObject({
        code: BOOK_PDF_TIMEOUT_CODE,
        retryable: true,
      });
      await vi.advanceTimersByTimeAsync(BOOK_PDF_TIMEOUT_MS - 1);
      expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["damaged", { health: "damaged" }],
    ["ok", { health: "ok" }],
    ["something newer", {}],
    [undefined, {}],
  ])("passes on what a save says about the world's health: %s", async (health, expected) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ ok: true, zeit: "10:00:00", revision: 1, health })),
    );
    const { ok, zeit, revision, ...rest } = await application.manuscript.save({ chapters: [] });
    expect([ok, zeit, revision]).toEqual([true, "10:00:00", 1]);
    expect(rest).toEqual(expected);
  });

  it.each([
    [{}, "Die Datei dieser Welt ist beschädigt. Vorhandene Sicherungen bleiben erhalten."],
    [
      { operation: "open" },
      "Diese Welt ist beschädigt und lässt sich nicht öffnen. Vorhandene Sicherungen bleiben erhalten.",
    ],
    [
      { operation: "save" },
      "Die Datei dieser Welt ist beschädigt. Lass dieses Fenster offen und rette deinen Text mit „Entwurf retten“.",
    ],
    [
      { operation: "version" },
      "Es wurde keine Version angelegt, weil die Datei dieser Welt beschädigt ist. Vorhandene Versionen bleiben erhalten.",
    ],
  ])("says what a damaged world means for %o", async (params, message) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: "world.damaged", retryable: false, params },
          }),
          { status: 500, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    await expect(application.manuscript.load()).rejects.toMatchObject({
      code: "world.damaged",
      message,
      retryable: false,
    });
  });

  it("loads the envelope, verifies its revision and exposes only the domain document", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(manuscriptFixture, 200, { ETag: '"7"' }));
    vi.stubGlobal("fetch", fetchMock);

    const manuscript = await application.manuscript.load();

    expect(manuscript.chapters[0].title).toBe("Die Ankunft");
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/manuscript?world=${WORLD_ID}`,
      expect.objectContaining({
        headers: { Accept: "application/vnd.quiltor.document.v1+json" },
      }),
    );
  });

  it("saves the same v1 envelope and keeps world routing out of the payload", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: '"7"' }))
      .mockResolvedValueOnce(
        response({
          ok: true,
          zeit: "12:00:00",
          revision: 8,
          warnings: ["backup.mirror_failed"],
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const manuscript = await application.manuscript.load();

    const result = await application.manuscript.save(manuscript);
    expect(result.warnings).toEqual(["backup.mirror_failed"]);

    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(url).toBe(`/api/manuscript?world=${WORLD_ID}`);
    expect(init.headers).toEqual(
      expect.objectContaining({
        "Content-Type": "application/json",
        "If-Match": '"7"',
      }),
    );
    expect(body).toEqual(manuscriptFixture);
    expect(body.payload).not.toHaveProperty("worldId");
  });

  it("hands a save that lost the connection on as a NetworkFailure, still a TypeError", async () => {
    const original = new TypeError("Load failed");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: '"7"' }))
      .mockRejectedValueOnce(original);
    vi.stubGlobal("fetch", fetchMock);
    const manuscript = await application.manuscript.load();

    const failure = await application.manuscript.save(manuscript).catch((error) => error);

    expect(failure).toBeInstanceOf(NetworkFailure);
    expect(failure).toBeInstanceOf(TypeError);
    expect(failure.message).toBe(
      "Quiltor ist gerade nicht erreichbar. Prüfe deine Verbindung und versuche es erneut.",
    );
    expect(failure.cause).toBe(original);
  });

  it.each(['"7"', 'W/"7"', '"7-gzip"', '"7-zstd"', '"7-br"', 'W/"7-zstd"'])(
    "reads the revision from the tag %s a compressing proxy leaves, and sends it back bare",
    async (etag) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: etag }))
        .mockResolvedValueOnce(response({ ok: true, zeit: "12:00:00", revision: 8 }));
      vi.stubGlobal("fetch", fetchMock);

      const manuscript = await application.manuscript.load();
      await application.manuscript.save(manuscript);

      const [, init] = fetchMock.mock.calls[1] as [string, RequestInit];
      expect(init.headers).toEqual(expect.objectContaining({ "If-Match": '"7"' }));
    },
  );

  it.each([
    ["Nginx", 'W/"7"', 'W/"8"'],
    ["Caddy", '"7-zstd"', '"8-zstd"'],
  ])(
    "round-trips revisions through %s proxy ETags without proxy syntax in the wire envelope",
    async (_proxy, initialTag, savedTag) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: initialTag }))
        .mockResolvedValueOnce(
          response({ ok: true, zeit: "12:00:00", revision: 8 }, 200, { ETag: savedTag }),
        )
        .mockResolvedValueOnce(response(manuscriptAtRevision(8), 200, { ETag: savedTag }))
        .mockResolvedValueOnce(response({ ok: true, zeit: "12:00:01", revision: 9 }));
      vi.stubGlobal("fetch", fetchMock);

      const manuscript = await application.manuscript.load();
      await application.manuscript.save(manuscript);
      const reloaded = await application.manuscript.load();
      await application.manuscript.save(reloaded);

      const firstSave = fetchMock.mock.calls[1][1] as RequestInit;
      expect(firstSave.headers).toEqual(expect.objectContaining({ "If-Match": '"7"' }));
      expect(JSON.parse(String(firstSave.body))).toEqual(manuscriptFixture);

      const secondSave = fetchMock.mock.calls[3][1] as RequestInit;
      expect(secondSave.headers).toEqual(expect.objectContaining({ "If-Match": '"8"' }));
      expect(JSON.parse(String(secondSave.body))).toEqual(manuscriptAtRevision(8));
    },
  );

  it.each(['"7-deflate"', '"7-"', '"abc"', "7", '"7"x', 'x"7"'])(
    "still refuses the tag %s",
    async (etag) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(response(manuscriptFixture, 200, { ETag: etag })),
      );

      await expect(application.manuscript.load()).rejects.toMatchObject({
        code: "invalid_response",
      });
    },
  );

  it("loads and saves Storyboards through their own revision channel", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(storyboardsFixture, 200, { ETag: '"3"' }))
      .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: '"7"' }))
      .mockResolvedValueOnce(response({ ok: true, zeit: "12:00:00", revision: 4 }));
    vi.stubGlobal("fetch", fetchMock);

    const storyboards = await application.storyboards.load();
    await application.manuscript.load();
    await application.storyboards.save(storyboards);

    const [url, init] = fetchMock.mock.calls[2] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(storyboards.boards[0]).toMatchObject({
      id: "main-storyboard",
      title: "Main Storyboard",
    });
    expect(url).toBe(`/api/storyboards?world=${WORLD_ID}`);
    expect(init.headers).toEqual(
      expect.objectContaining({
        "Content-Type": "application/json",
        "If-Match": '"3"',
      }),
    );
    expect(body).toEqual(storyboardsFixture);
  });

  it("maps malformed JSON and revision disagreement to a stable application code", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(response({ chapters: [] }))
        .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: '"9"' })),
    );

    await expect(application.manuscript.load()).rejects.toMatchObject({
      code: "invalid_response",
    });
    await expect(application.manuscript.load()).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("uses an ETag fallback only when it is a safe non-negative integer", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          response(envelopeWithoutRevision(), 200, { ETag: `"${Number.MAX_SAFE_INTEGER}"` }),
        )
        .mockResolvedValueOnce(
          response(envelopeWithoutRevision(), 200, { ETag: `"${Number.MAX_SAFE_INTEGER + 1}"` }),
        )
        .mockResolvedValueOnce(response(envelopeWithoutRevision(), 200, { ETag: '"Infinity"' })),
    );

    await expect(application.manuscript.load()).resolves.toBeDefined();
    await expect(application.manuscript.load()).rejects.toMatchObject({
      code: "invalid_response",
    });
    await expect(application.manuscript.load()).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("takes the revision from the ETag when the envelope carries none", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response(envelopeWithoutRevision(), 200, { ETag: '"7"' })),
    );

    await expect(application.manuscript.peek()).resolves.toMatchObject({ revision: 7 });
  });

  it("rejects a save response whose ETag disagrees with its revision", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: '"7"' }))
        .mockResolvedValueOnce(
          response({ ok: true, zeit: "12:00:00", revision: 8 }, 200, { ETag: 'W/"9-zstd"' }),
        ),
    );

    const manuscript = await application.manuscript.load();
    await expect(application.manuscript.save(manuscript)).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("preserves the structured revision conflict returned by a save", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: '"7"' }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: false, error: revisionConflict }), {
            status: 409,
            headers: { "Content-Type": "application/json" },
          }),
        ),
    );

    const manuscript = await application.manuscript.load();

    await expect(application.manuscript.save(manuscript)).rejects.toMatchObject({
      code: "document.revision_conflict",
      category: "conflict",
      params: { document: "manuscript", expected: 11, actual: 12 },
      retryable: true,
    });
  });

  it("peeks at a persisted revision without changing the active write revision", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: '"7"' }))
      .mockResolvedValueOnce(response(manuscriptAtRevision(9), 200, { ETag: '"9"' }))
      .mockResolvedValueOnce(response({ ok: true, zeit: "12:00:00", revision: 8 }));
    vi.stubGlobal("fetch", fetchMock);

    const local = await application.manuscript.load();
    const persisted = await application.manuscript.peek();
    await application.manuscript.save(local);

    expect(persisted.revision).toBe(9);
    expect((fetchMock.mock.calls[2][1] as RequestInit).headers).toEqual(
      expect.objectContaining({ "If-Match": '"7"' }),
    );
  });

  describe("naming the save (T-428)", () => {
    const headersOf = (mock: ReturnType<typeof vi.fn>, call: number) =>
      (mock.mock.calls[call][1] as RequestInit).headers as Record<string, string>;
    const families = [
      ["manuscript", () => application.manuscript, manuscriptFixture],
      ["storyboards", () => application.storyboards, storyboardsFixture],
      ["story world", () => application.storyWorld, storyWorldFixture],
    ] as const;

    it.each(families)("marks every %s save, also after a failed one", async (_n, gateway, wire) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(response(wire, 200, { ETag: `"${wire.revision}"` }))
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockResolvedValueOnce(response({ ok: true, zeit: "12:00:00", revision: 99 }))
        .mockResolvedValueOnce(response({ ok: true, zeit: "12:00:01", revision: 100 }));
      vi.stubGlobal("fetch", fetchMock);
      const target = gateway();
      expect(target.saveMark()).toBeUndefined();
      const document = (await target.load()) as never;

      await expect(target.save(document)).rejects.toThrow();
      await target.save(document);
      await target.save(document);

      const sent = [1, 2, 3].map((call) => headersOf(fetchMock, call));
      const [writer] = sent[0]["Quiltor-Save"].split(":");
      expect(writer).toMatch(/^[A-Za-z0-9-]{8,64}$/);
      expect(sent.map((headers) => headers["Quiltor-Save"])).toEqual([
        `${writer}:1`,
        `${writer}:2`,
        `${writer}:3`,
      ]);
      // The lost answer never moved the revision; the confirmed one did.
      expect(sent.map((headers) => headers["If-Match"])).toEqual([
        `"${wire.revision}"`,
        `"${wire.revision}"`,
        '"99"',
      ]);
      expect(sent.every((headers) => !("Quiltor-Save-Continues" in headers))).toBe(true);
    });

    it("is another writer in every gateway", async () => {
      const fetchMock = vi.fn(async () => response({ ok: true, zeit: "12:00:00", revision: 1 }));
      vi.stubGlobal("fetch", fetchMock);
      const other = createHttpApplicationGateway(createPlatformGateway());
      other.worlds.select(WORLD_ID);
      await application.manuscript.save({ chapters: [] });
      await other.manuscript.save({ chapters: [] });
      expect(application.manuscript.saveMark()?.writer).not.toBe(
        other.manuscript.saveMark()?.writer,
      );
    });

    it("knows the mark as soon as the promise exists, and before any answer", async () => {
      const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", fetchMock);
      void application.manuscript.save({ chapters: [] });
      const first = application.manuscript.saveMark();
      expect(first?.seq).toBe(1);
      expect(headersOf(fetchMock, 0)["Quiltor-Save"]).toBe(`${first?.writer}:1`);
      void application.manuscript.save({ chapters: [] });
      expect(application.manuscript.saveMark()).toEqual({ writer: first?.writer, seq: 2 });
    });

    it("keeps the mark when the data cannot be encoded, and sends nothing", async () => {
      const fetchMock = vi.fn(() => new Promise<Response>(() => {}));
      vi.stubGlobal("fetch", fetchMock);
      void application.manuscript.save({ chapters: [] });
      const before = application.manuscript.saveMark();
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      const broken = { chapters: [], extension: cyclic } as never;
      const onSent = vi.fn();
      await expect(application.manuscript.save(broken)).rejects.toThrow();
      await expect(application.manuscript.saveExpected(broken, 0, [], onSent)).rejects.toThrow();
      expect(application.manuscript.saveMark()).toEqual(before);
      expect(onSent).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("sends the saves a taken-over draft continues, and no header for none", async () => {
      const fetchMock = vi.fn(async () => response({ ok: true, zeit: "12:00:00", revision: 1 }));
      vi.stubGlobal("fetch", fetchMock);
      const marks = [
        { writer: "writer-aaaa", seq: 3 },
        { writer: "writer-bbbb", seq: 1 },
      ];
      await application.manuscript.saveExpected({ chapters: [] }, 0, marks);
      await application.manuscript.saveExpected({ chapters: [] }, 1, []);
      expect(headersOf(fetchMock, 0)["Quiltor-Save-Continues"]).toBe(
        "writer-aaaa:3, writer-bbbb:1",
      );
      expect("Quiltor-Save-Continues" in headersOf(fetchMock, 1)).toBe(false);
    });
  });

  // D-430: the server takes a writer's next save for one that contains the save before.
  describe("a line of work", () => {
    const body = (text: string) => ({
      chapters: [{ id: "c1", title: "", body: text, note: "" }],
    });
    const ok = (revision: number) => response({ ok: true, zeit: "12:00:00", revision });
    const at = (revision: number) =>
      response(manuscriptAtRevision(revision), 200, { ETag: `"${revision}"` });
    const conflict = () =>
      new Response(JSON.stringify({ ok: false, error: revisionConflict }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      });
    const lost = () => Promise.reject(new TypeError("Failed to fetch"));
    /** What the PUTs of a run named: their expected revision, whose they are, which of them. */
    let answers: (() => Response | Promise<Response>)[];
    let puts: { base: string; writer: string; seq: string }[];
    const gateway = () => application.manuscript;
    beforeEach(() => {
      answers = [];
      puts = [];
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
        if (init?.method === "PUT") {
          const headers = init.headers as Record<string, string>;
          const [writer, seq] = headers["Quiltor-Save"].split(":");
          puts.push({ base: headers["If-Match"], writer, seq });
        }
        const answer = answers.shift();
        if (!answer) throw new Error("nothing to answer with");
        return answer();
      });
    });
    const writers = () => {
      const names = [...new Set(puts.map(({ writer }) => writer))];
      return puts.map(({ writer, seq }) => `${"ABCDE"[names.indexOf(writer)]}${seq}`);
    };

    it("goes on through saves, answered or not", async () => {
      answers = [() => at(7), () => ok(8), lost, () => ok(9)];
      await gateway().load();
      await gateway().save(body("1"));
      await gateway()
        .save(body("2"))
        .catch(() => undefined);
      await gateway().save(body("3"));
      expect(writers()).toEqual(["A1", "A2", "A3"]);
      expect(puts.map(({ base }) => base)).toEqual(['"7"', '"8"', '"8"']);
    });

    it("ends where a version is loaded", async () => {
      answers = [() => at(7), lost, () => at(7), () => ok(8)];
      await gateway().load();
      await gateway()
        .save(body("1"))
        .catch(() => undefined);
      await gateway().load();
      expect(gateway().saveMark()).toBeUndefined();
      await gateway().save(body("2"));
      expect(writers()).toEqual(["A1", "B1"]);
    });

    it("ends where the server's version is adopted", async () => {
      answers = [() => at(7), lost, () => at(7), () => ok(8)];
      await gateway().load();
      await gateway()
        .save(body("1"))
        .catch(() => undefined);
      gateway().adoptPersisted(await gateway().peek());
      expect(gateway().saveMark()).toBeUndefined();
      await gateway().save(body("2"));
      expect(writers()).toEqual(["A1", "B1"]);
    });

    it("does not end where a version is only looked at", async () => {
      answers = [() => at(7), lost, () => at(7), () => ok(8)];
      await gateway().load();
      await gateway()
        .save(body("1"))
        .catch(() => undefined);
      await gateway().peek();
      await gateway().save(body("2"));
      expect(writers()).toEqual(["A1", "A2"]);
    });

    it("ends where another world is selected, though nothing is loaded and the number is the same", async () => {
      answers = [lost, () => ok(1)];
      await gateway()
        .save(body("1"))
        .catch(() => undefined);
      application.worlds.select(WORLD_ID);
      expect(gateway().saveMark()).toBeUndefined();
      await gateway().save(body("2"));
      expect(writers()).toEqual(["A1", "B1"]);
    });

    it("ends with a conflict", async () => {
      answers = [() => at(7), conflict, () => ok(8)];
      await gateway().load();
      await gateway()
        .save(body("1"))
        .catch(() => undefined);
      expect(gateway().saveMark()).toBeUndefined();
      await gateway().save(body("2"));
      expect(writers()).toEqual(["A1", "B1"]);
    });

    it("does not end with another refusal", async () => {
      answers = [() => at(7), () => new Response("{}", { status: 503 }), () => ok(8)];
      await gateway().load();
      await gateway()
        .save(body("1"))
        .catch(() => undefined);
      await gateway().save(body("2"));
      expect(writers()).toEqual(["A1", "A2"]);
    });

    it("is another one for a save against an expected version, and goes on with that once it is stored", async () => {
      const onSent = vi.fn();
      answers = [() => at(7), () => ok(8), () => ok(9), () => ok(10)];
      await gateway().load();
      await gateway().save(body("1"));
      const saving = gateway().saveExpected(body("Entwurf"), 7, [], onSent);
      expect(onSent).toHaveBeenCalledExactlyOnceWith({ writer: puts[1].writer, seq: 1 });
      // What is on the page does not contain it yet.
      expect(gateway().saveMark()?.writer).toBe(puts[0].writer);
      const stored = await saving;
      // Not before the caller shows what it saved.
      expect(gateway().saveMark()?.writer).toBe(puts[0].writer);
      expect(gateway().revision()).toBe(8);
      expect(stored.goOn?.()).toBe(true);
      expect(stored.goOn?.()).toBe(true);
      await gateway().save(body("Entwurf und mehr"));
      expect(writers()).toEqual(["A1", "B1", "B2"]);
      expect(puts[2].base).toBe('"9"');
    });

    it("is not left for one that was stored where the caller does not go on with it (T-427-3)", async () => {
      answers = [() => at(7), () => ok(8), () => ok(9)];
      await gateway().load();
      await gateway().saveExpected(body("Entwurf"), 7);
      await gateway().save(body("anderes"));
      expect(writers()).toEqual(["A1", "B1"]);
      expect(puts[1].base).toBe('"7"');
    });

    it("goes on once only, however often it is told to", async () => {
      answers = [() => at(7), () => ok(8), () => ok(9), () => ok(10)];
      await gateway().load();
      const stored = await gateway().saveExpected(body("Entwurf"), 7);
      expect(stored.goOn?.()).toBe(true);
      await gateway().save(body("weiter"));
      expect(stored.goOn?.()).toBe(true);
      await gateway().save(body("weiter und weiter"));
      expect(puts.map(({ base }) => base)).toEqual(['"7"', '"8"', '"9"']);
    });

    it("begins a new line where the page leaves its own", async () => {
      answers = [() => at(7), lost, lost, () => ok(8), () => ok(9)];
      await gateway().load();
      await gateway()
        .save(body("1"))
        .catch(() => undefined);
      await gateway()
        .saveExpected(body("Entwurf"), 6)
        .catch(() => undefined);
      gateway().leaveLine();
      expect(gateway().saveMark()).toBeUndefined();
      expect(gateway().revision()).toBe(7);
      await gateway().save(body("2"));
      // And the very same request does not take the old line up again.
      await gateway().saveExpected(body("Entwurf"), 6);
      expect(writers()).toEqual(["A1", "B1", "C1", "D1"]);
    });

    it("is left for that one only when it was stored", async () => {
      answers = [() => at(7), lost, () => ok(8)];
      await gateway().load();
      await gateway()
        .saveExpected(body("Entwurf"), 6)
        .catch(() => undefined);
      expect(gateway().saveMark()).toBeUndefined();
      await gateway().save(body("anderes"));
      expect(writers()).toEqual(["A1", "B1"]);
      expect(puts[1].base).toBe('"7"');
    });

    it("is another one for what is typed while such a save is out", async () => {
      answers = [() => at(1), () => new Promise<Response>(() => undefined), conflict];
      await gateway().load();
      void gateway().saveExpected(body("Entwurf"), 1);
      await gateway()
        .save(body("neu"))
        .catch(() => undefined);
      expect(writers()).toEqual(["A1", "B1"]);
      expect(puts.map(({ base }) => base)).toEqual(['"1"', '"1"']);
    });

    it("sends the very same request once while it is out, and again after its answer was lost", async () => {
      let lose: (reason: unknown) => void = () => undefined;
      answers = [
        () => at(7),
        () =>
          new Promise<Response>((_resolve, reject) => {
            lose = reject;
          }),
        () => ok(8),
      ];
      await gateway().load();
      const onSent = vi.fn();
      const both = [
        gateway().saveExpected(body("Entwurf"), 6, [], onSent),
        gateway().saveExpected(body("Entwurf"), 6, [], onSent),
      ];
      expect(writers()).toEqual(["A1"]);
      expect(onSent).toHaveBeenCalledOnce();
      lose(new TypeError("Failed to fetch"));
      for (const one of both) await expect(one).rejects.toThrow();
      await gateway().saveExpected(body("Entwurf"), 6, [], onSent);
      expect(writers()).toEqual(["A1", "A2"]);
      expect(onSent).toHaveBeenCalledTimes(2);
    });

    it("keeps another request apart while one is out", async () => {
      answers = [() => at(7), () => new Promise<Response>(() => undefined), () => ok(8)];
      await gateway().load();
      void gateway().saveExpected(body("Entwurf"), 6);
      await gateway().saveExpected(body("anderer"), 6);
      expect(writers()).toEqual(["A1", "B1"]);
    });

    it("is the same one when the same request is sent again, as it must be (T-428)", async () => {
      answers = [() => at(7), lost, () => ok(8)];
      await gateway().load();
      await gateway()
        .saveExpected(body("Entwurf"), 6)
        .catch(() => undefined);
      await gateway().saveExpected(body("Entwurf"), 6);
      expect(writers()).toEqual(["A1", "A2"]);
    });

    it("is a new one once the same request, lost before, was stored", async () => {
      answers = [() => at(7), lost, () => ok(8), () => ok(9)];
      await gateway().load();
      await gateway()
        .saveExpected(body("Entwurf"), 6)
        .catch(() => undefined);
      await gateway().saveExpected(body("Entwurf"), 6);
      await gateway().saveExpected(body("Entwurf"), 6);
      expect(writers()).toEqual(["A1", "A2", "B1"]);
    });

    it.each([
      ["another text", lost, body("anderer Entwurf"), 6],
      ["another expected version", lost, body("Entwurf"), 5],
      ["the same after a conflict", conflict, body("Entwurf"), 6],
      ["the same after it was stored", () => ok(8), body("Entwurf"), 6],
    ])("is a new one for %s", async (_name, first, document, base) => {
      answers = [() => at(7), first, () => ok(9)];
      await gateway().load();
      await gateway()
        .saveExpected(body("Entwurf"), 6)
        .catch(() => undefined);
      await gateway().saveExpected(document, base);
      expect(writers()).toEqual(["A1", "B1"]);
    });

    it.each([
      ["save", () => gateway().save(body("1"))],
      ["saveExpected", () => gateway().saveExpected(body("1"), 7)],
    ])("is not taken up again by a late answer to %s", async (_name, send) => {
      let answer: (response: Response) => void = () => undefined;
      const late = new Promise<Response>((resolve) => {
        answer = resolve;
      });
      answers = [() => at(7), () => late, () => at(8), () => ok(9)];
      await gateway().load();
      const sending = send();
      await gateway().load();
      answer(ok(20));
      const lateAnswer = (await sending) as { revision: number; goOn?: () => boolean };
      expect(lateAnswer).toMatchObject({ revision: 20 });
      expect(lateAnswer.goOn?.() ?? false).toBe(false);
      expect(gateway().revision()).toBe(8);
      expect(gateway().saveMark()).toBeUndefined();
      await gateway().save(body("2"));
      expect(writers()).toEqual(["A1", "B1"]);
      expect(puts[1].base).toBe('"8"');
    });

    it("is not ended by a late conflict of an earlier one", async () => {
      let answer: (response: Response) => void = () => undefined;
      const late = new Promise<Response>((resolve) => {
        answer = resolve;
      });
      answers = [() => at(7), () => late, () => at(8), () => ok(9), () => ok(10)];
      await gateway().load();
      const sending = gateway().save(body("1"));
      await gateway().load();
      await gateway().save(body("2"));
      answer(conflict());
      await expect(sending).rejects.toMatchObject({ category: "conflict" });
      await gateway().save(body("3"));
      expect(writers()).toEqual(["A1", "B1", "B2"]);
    });
  });

  it("revalidates an explicitly reviewed revision when resolving a conflict", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: '"7"' }))
      .mockResolvedValueOnce(response(manuscriptAtRevision(8), 200, { ETag: '"8"' }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, error: revisionConflict }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const local = await application.manuscript.load();
    const reviewed = await application.manuscript.peek();
    await expect(
      application.manuscript.saveExpected(local, reviewed.revision),
    ).rejects.toMatchObject({ category: "conflict" });
    expect((fetchMock.mock.calls[2][1] as RequestInit).headers).toEqual(
      expect.objectContaining({ "If-Match": '"8"' }),
    );
  });

  it("adopts a reviewed persisted revision only through the explicit adoption step", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: '"7"' }))
      .mockResolvedValueOnce(response(manuscriptAtRevision(9), 200, { ETag: '"9"' }))
      .mockResolvedValueOnce(response({ ok: true, zeit: "12:00:00", revision: 10 }));
    vi.stubGlobal("fetch", fetchMock);

    await application.manuscript.load();
    const reviewed = await application.manuscript.peek();
    const adopted = application.manuscript.adoptPersisted(reviewed);
    await application.manuscript.save(adopted);

    expect((fetchMock.mock.calls[2][1] as RequestInit).headers).toEqual(
      expect.objectContaining({ "If-Match": '"9"' }),
    );
  });

  it("does not adopt late load revisions across world selection generations", async () => {
    const firstA = deferred<Response>();
    const worldB = deferred<Response>();
    const secondA = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(firstA.promise)
      .mockReturnValueOnce(worldB.promise)
      .mockReturnValueOnce(secondA.promise)
      .mockResolvedValueOnce(response({ ok: true, zeit: "12:00:00", revision: 31 }));
    vi.stubGlobal("fetch", fetchMock);

    const oldA = application.manuscript.load();
    application.worlds.select("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    const loadB = application.manuscript.load();
    application.worlds.select(WORLD_ID);
    const currentA = application.manuscript.load();

    secondA.resolve(response(manuscriptAtRevision(30), 200, { ETag: '"30"' }));
    await currentA;
    worldB.resolve(response(manuscriptAtRevision(20), 200, { ETag: '"20"' }));
    await loadB;
    firstA.resolve(response(manuscriptAtRevision(10), 200, { ETag: '"10"' }));
    const manuscript = await oldA;
    await application.manuscript.save(manuscript);

    expect(fetchMock.mock.calls.slice(0, 3).map(([url]) => url)).toEqual([
      `/api/manuscript?world=${WORLD_ID}`,
      "/api/manuscript?world=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      `/api/manuscript?world=${WORLD_ID}`,
    ]);
    expect((fetchMock.mock.calls[3][1] as RequestInit).headers).toEqual(
      expect.objectContaining({ "If-Match": '"30"' }),
    );
  });

  it("does not adopt a late save revision after selecting another world", async () => {
    const lateSave = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(manuscriptFixture, 200, { ETag: '"7"' }))
      .mockReturnValueOnce(lateSave.promise)
      .mockResolvedValueOnce(response(manuscriptAtRevision(3), 200, { ETag: '"3"' }))
      .mockResolvedValueOnce(response({ ok: true, zeit: "12:00:00", revision: 4 }));
    vi.stubGlobal("fetch", fetchMock);

    const manuscriptA = await application.manuscript.load();
    const savingA = application.manuscript.save(manuscriptA);
    application.worlds.select("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    const manuscriptB = await application.manuscript.load();
    lateSave.resolve(response({ ok: true, zeit: "12:00:00", revision: 8 }));
    await savingA;
    await application.manuscript.save(manuscriptB);

    expect(fetchMock.mock.calls[1][0]).toBe(`/api/manuscript?world=${WORLD_ID}`);
    expect((fetchMock.mock.calls[3][1] as RequestInit).headers).toEqual(
      expect.objectContaining({ "If-Match": '"3"' }),
    );
  });

  it("does not adopt a peek result from an earlier world selection", async () => {
    const latePeek = deferred<Response>();
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(latePeek.promise)
      .mockResolvedValueOnce(response(manuscriptAtRevision(3), 200, { ETag: '"3"' }))
      .mockResolvedValueOnce(response({ ok: true, zeit: "12:00:00", revision: 4 }));
    vi.stubGlobal("fetch", fetchMock);

    const peekedA = application.manuscript.peek();
    application.worlds.select("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    const manuscriptB = await application.manuscript.load();
    latePeek.resolve(response(manuscriptAtRevision(9), 200, { ETag: '"9"' }));
    const stalePersisted = await peekedA;
    let staleError: unknown;
    try {
      application.manuscript.adoptPersisted(stalePersisted);
    } catch (error) {
      staleError = error;
    }
    expect(staleError).toMatchObject({
      code: "document.revision_conflict",
      category: "conflict",
      retryable: true,
    });
    await application.manuscript.save(manuscriptB);

    expect((fetchMock.mock.calls[2][1] as RequestInit).headers).toEqual(
      expect.objectContaining({ "If-Match": '"3"' }),
    );
  });

  it("continues to adopt an explicit untracked persisted document", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ ok: true, zeit: "12:00:00", revision: 12 }));
    vi.stubGlobal("fetch", fetchMock);
    const explicit = {
      document: { chapters: [] },
      revision: 11,
    };

    const adopted = application.manuscript.adoptPersisted(explicit);
    await application.manuscript.save(adopted);

    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toEqual(
      expect.objectContaining({ "If-Match": '"11"' }),
    );
  });
});

describe("a document the contract refuses (T-700)", () => {
  const layout = { ...DEFAULT_BOOK_LAYOUT, widows: "6" as never };
  it.each([
    ["save", "a value out of place", { bookLayout: layout }, "widows"],
    ["saveExpected", "a value out of place", { bookLayout: layout }, "widows"],
    ["save", "no list of chapters", { chapters: "kaputt" as never }, "chapters"],
  ] as const)(
    "%s sends nothing with %s and says so in the author's words",
    async (way, _what, wrong, path) => {
      const fetchMock = vi.fn(async () => response(manuscriptFixture));
      vi.stubGlobal("fetch", fetchMock);
      const manuscript = { ...(await application.manuscript.load()), ...wrong };
      fetchMock.mockClear();
      const saving =
        way === "save"
          ? application.manuscript.save(manuscript)
          : application.manuscript.saveExpected(manuscript, 7);
      await expect(saving).rejects.toMatchObject({
        code: SAVE_INVALID_CODE,
        message:
          "Quiltor kann diesen Stand nicht speichern, weil er einen ungültigen Wert enthält.",
        params: { path: expect.stringContaining(path) },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe("a manuscript save whose answer does not come (D-F-R2-5)", () => {
  /** A PUT that only ends when it is aborted; every GET answers with `read()`. */
  function serverThatHangs(read: () => Promise<Response> | Response) {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method !== "PUT") return Promise.resolve(read());
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT");
    return { fetchMock, puts };
  }

  async function loadedAtSeven(read: (url: string) => Promise<Response> | Response) {
    const server = serverThatHangs(() => response(manuscriptAtRevision(7), 200, { ETag: '"7"' }));
    const manuscript = await application.manuscript.load();
    server.fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method !== "PUT") return Promise.resolve(read(url));
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
      });
    });
    return { ...server, manuscript };
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits until the limit, then asks and takes a stored version that is the text it sent", async () => {
    const { manuscript, puts, fetchMock } = await loadedAtSeven(() =>
      response(manuscriptAtRevision(8), 200, { ETag: '"8"' }),
    );
    const saving = application.manuscript.save(manuscript);
    await vi.advanceTimersByTimeAsync(MANUSCRIPT_SAVE_TIMEOUT_MS - 1);
    expect(puts()[0][1]?.signal?.aborted).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(saving).resolves.toMatchObject({ ok: true, revision: 8 });
    expect(puts()).toHaveLength(1);
    // The answer is still lost for the server: the page stays where its save went on from, and
    // the next save goes on on the same line (F-R2-5-1).
    expect(application.manuscript.revision()).toBe(7);
    fetchMock.mockResolvedValueOnce(response({ ok: true, zeit: "12:01:00", revision: 9 }));
    await expect(application.manuscript.save(manuscript)).resolves.toMatchObject({ revision: 9 });
    const [one, two] = puts().map(([, init]) => init?.headers as Record<string, string>);
    const [writer, seq] = one["Quiltor-Save"].split(":");
    expect(two["Quiltor-Save"]).toBe(`${writer}:${Number(seq) + 1}`);
    expect(two["If-Match"]).toBe('"7"');
    expect(application.manuscript.revision()).toBe(9);
  });

  it("says not saved when the server still holds the version the save went on from", async () => {
    const { manuscript, puts } = await loadedAtSeven(() =>
      response(manuscriptAtRevision(7), 200, { ETag: '"7"' }),
    );
    const saving = application.manuscript.save(manuscript);
    const outcome = expect(saving).rejects.toMatchObject({ code: SAVE_TIMEOUT_CODE });
    await vi.advanceTimersByTimeAsync(MANUSCRIPT_SAVE_TIMEOUT_MS);
    await outcome;
    expect(puts()).toHaveLength(1);
    expect(application.manuscript.revision()).toBe(7);
  });

  it("does not take a newer version with other text as its own", async () => {
    const other = manuscriptAtRevision(8);
    const payload = other.payload as { chapters: Array<{ body: string }> };
    payload.chapters[0].body = `${payload.chapters[0].body} Aus einem anderen Tab.`;
    const { manuscript } = await loadedAtSeven(() => response(other, 200, { ETag: '"8"' }));
    const saving = application.manuscript.save(manuscript);
    const outcome = expect(saving).rejects.toMatchObject({ code: SAVE_TIMEOUT_CODE });
    await vi.advanceTimersByTimeAsync(MANUSCRIPT_SAVE_TIMEOUT_MS);
    await outcome;
    expect(application.manuscript.revision()).toBe(7);
  });

  it("says not saved when the question hangs as well", async () => {
    const { manuscript, fetchMock } = await loadedAtSeven(() => new Promise<Response>(() => {}));
    // The question ends only when it is aborted.
    fetchMock.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    const saving = application.manuscript.save(manuscript);
    const outcome = expect(saving).rejects.toMatchObject({ code: SAVE_TIMEOUT_CODE });
    await vi.advanceTimersByTimeAsync(MANUSCRIPT_SAVE_TIMEOUT_MS + SAVE_CLARIFY_TIMEOUT_MS - 1);
    const question = fetchMock.mock.calls.at(-1)?.[1];
    expect(question?.method).toBeUndefined();
    expect(question?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
  });

  /** An export of this window that lasts until the returned function is called. */
  function exportBegins() {
    let end = () => {};
    const exported = whileExporting(() => new Promise<void>((resolve) => (end = resolve)));
    return async () => {
      end();
      await exported;
    };
  }

  const hangs = (init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () =>
        reject(new DOMException("aborted", "AbortError")),
      );
    });

  it("does not give up the question while this window makes a PDF (T-555)", async () => {
    const { manuscript, fetchMock } = await loadedAtSeven(() => new Promise<Response>(() => {}));
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => hangs(init));
    const saving = application.manuscript.save(manuscript);
    const outcome = expect(saving).rejects.toMatchObject({ code: SAVE_TIMEOUT_CODE });
    await vi.advanceTimersByTimeAsync(MANUSCRIPT_SAVE_TIMEOUT_MS);
    const end = exportBegins();
    await vi.advanceTimersByTimeAsync(SAVE_CLARIFY_TIMEOUT_MS * 2);
    expect(fetchMock.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(false);
    await end();
    await vi.advanceTimersByTimeAsync(SAVE_CLARIFY_TIMEOUT_MS);
    await outcome;
  });

  it("does not give up the question for the world while this window makes a PDF", async () => {
    const { manuscript, fetchMock } = await loadedAtSeven(() =>
      response(manuscriptAtRevision(8), 200, { ETag: '"8"' }),
    );
    const answered = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url.startsWith("/api/worlds") ? hangs(init) : answered(url, init),
    );
    const saving = application.manuscript.save(manuscript);
    await vi.advanceTimersByTimeAsync(MANUSCRIPT_SAVE_TIMEOUT_MS);
    const end = exportBegins();
    await vi.advanceTimersByTimeAsync(SAVE_CLARIFY_TIMEOUT_MS * 2);
    const world = fetchMock.mock.calls.at(-1);
    expect(world?.[0]).toBe("/api/worlds");
    expect(world?.[1]?.signal?.aborted).toBe(false);
    await end();
    await vi.advanceTimersByTimeAsync(SAVE_CLARIFY_TIMEOUT_MS);
    await expect(saving).resolves.toMatchObject({ ok: true, revision: 8 });
  });

  it("goes on on the same line when tried again, so a late arrival is no conflict (D-430)", async () => {
    const { manuscript, puts, fetchMock } = await loadedAtSeven(() =>
      response(manuscriptAtRevision(7), 200, { ETag: '"7"' }),
    );
    const first = application.manuscript.save(manuscript).catch((error) => error);
    await vi.advanceTimersByTimeAsync(MANUSCRIPT_SAVE_TIMEOUT_MS);
    expect(await first).toMatchObject({ code: SAVE_TIMEOUT_CODE });
    // The server took the aborted save after all; the author tries again.
    fetchMock.mockResolvedValueOnce(response({ ok: true, zeit: "12:01:00", revision: 9 }));
    await expect(application.manuscript.save(manuscript)).resolves.toMatchObject({ revision: 9 });
    const [one, two] = puts().map(([, init]) => init?.headers as Record<string, string>);
    const [writer, seq] = one["Quiltor-Save"].split(":");
    expect(two["Quiltor-Save"]).toBe(`${writer}:${Number(seq) + 1}`);
    expect(two["If-Match"]).toBe('"7"');
  });

  it("hands on the world, as a save's own answer does, so a preview made real is known (F-R2-5-2)", async () => {
    const world = {
      id: WORLD_ID,
      title: "Meine Welt",
      backupUrl: "",
      updated: "2026-12-19T12:00:00",
    };
    const { manuscript, puts } = await loadedAtSeven((url: string) =>
      url.startsWith("/api/worlds")
        ? response({ ok: true, worlds: [world] })
        : response(manuscriptAtRevision(8), 200, { ETag: '"8"' }),
    );
    const saving = application.manuscript.save(manuscript);
    await vi.advanceTimersByTimeAsync(MANUSCRIPT_SAVE_TIMEOUT_MS);
    await expect(saving).resolves.toMatchObject({ ok: true, revision: 8, world });
    expect(puts()).toHaveLength(1);
  });

  it("still says saved when the world cannot be read after the question", async () => {
    const { manuscript } = await loadedAtSeven((url: string) =>
      url.startsWith("/api/worlds")
        ? Promise.reject(new TypeError("Failed to fetch"))
        : response(manuscriptAtRevision(8), 200, { ETag: '"8"' }),
    );
    const saving = application.manuscript.save(manuscript);
    await vi.advanceTimersByTimeAsync(MANUSCRIPT_SAVE_TIMEOUT_MS);
    const result = await saving;
    expect(result).toMatchObject({ ok: true, revision: 8 });
    expect(result).not.toHaveProperty("world");
  });

  it("puts no limit on the other documents", async () => {
    const { fetchMock } = serverThatHangs(() =>
      response({ ...JSON.parse(JSON.stringify(storyboardsFixture)), revision: 3 }),
    );
    const storyboards = await application.storyboards.load();
    void application.storyboards.save(storyboards).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(MANUSCRIPT_SAVE_TIMEOUT_MS * 2);
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(put?.[1]?.signal).toBeUndefined();
  });
});
