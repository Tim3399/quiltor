import type { Manuscript } from "../../modules/manuscript";
import type { FigureState } from "../../modules/story-world";
import type { StoryboardState } from "../../modules/storyboard";
import type {
  DocumentsGateway,
  ManuscriptDocxPreset,
  ManuscriptDocxPreview,
  ManuscriptDocxWarningCode,
  ManuscriptExportPreset,
  ManuscriptExportPreview,
  ManuscriptExportWarningCode,
  ManuscriptGateway,
  StoredRevisions,
  StoryboardsGateway,
  StoryWorldGateway,
} from "../application";
import { ApplicationGatewayError, BOOK_PDF_TIMEOUT_CODE } from "../application";
import { isSameDocumentV1 } from "../contracts/v1/documentCheck";
import { decodeManuscriptV1, encodeManuscriptV1 } from "../contracts/v1/manuscript";
import { decodeStoryboardsV1, encodeStoryboardsV1 } from "../contracts/v1/storyboards";
import { decodeStoryWorldV1, encodeStoryWorldV1 } from "../contracts/v1/storyWorld";
import { FileSaveError, saveBlob, saveFailureMessage } from "../fileSave";
import type { PlatformGateway } from "../PlatformGateway";
import { whileExporting } from "../exportClock";
import { createDocumentTransport } from "./documentTransport";
import { currentMessages } from "./locale";
import {
  BOOK_PDF_PATH,
  fetchOrFail,
  type HttpApplicationState,
  httpResponseError,
  invalidResponse,
  readBlob,
  readJson,
  requestJson,
  safeCount,
  withWorldBody,
  withWorldQuery,
} from "./request";

const DOCX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const EPUB_MEDIA_TYPE = "application/epub+zip";
const EXPORT_WARNING_CODES = new Set<ManuscriptExportWarningCode>([
  "notes",
  "references",
  "folders",
  "excluded_chapters",
  "extensions",
]);
const PREVIEW_BASE_KEYS = [
  "preset",
  "revision",
  "sourceSha256",
  "fileName",
  "chapters",
  "counts",
  "warnings",
] as const;
const EPUB_LANGUAGE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(record);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

function unicodeLength(value: string): number {
  return [...value].length;
}

function decodeManuscriptExportPreview(
  value: unknown,
  expectedPreset: ManuscriptExportPreset,
): ManuscriptExportPreview {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidResponse();
  const record = value as Record<string, unknown>;
  const expectedFileName =
    expectedPreset === "editor"
      ? "Quiltor-Manuskript.docx"
      : expectedPreset === "normseite"
        ? "Quiltor-Normseite.docx"
        : "Quiltor-Manuskript.epub";
  const expectedKeys =
    expectedPreset === "epub" ? [...PREVIEW_BASE_KEYS, "metadata"] : PREVIEW_BASE_KEYS;
  if (
    !hasExactKeys(record, expectedKeys) ||
    record.preset !== expectedPreset ||
    record.fileName !== expectedFileName ||
    !Number.isSafeInteger(record.revision) ||
    Number(record.revision) < 0 ||
    typeof record.sourceSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(record.sourceSha256) ||
    !Array.isArray(record.chapters) ||
    record.chapters.length < 1 ||
    record.chapters.length > 10_000 ||
    !record.counts ||
    typeof record.counts !== "object" ||
    Array.isArray(record.counts) ||
    !Array.isArray(record.warnings) ||
    record.warnings.length > EXPORT_WARNING_CODES.size
  ) {
    invalidResponse();
  }
  const chapterIds = new Set<string>();
  const chapters = record.chapters.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) invalidResponse();
    const chapter = value as Record<string, unknown>;
    if (
      !hasExactKeys(chapter, ["id", "title", "words", "excerpt"]) ||
      typeof chapter.id !== "string" ||
      unicodeLength(chapter.id) < 1 ||
      unicodeLength(chapter.id) > 200 ||
      typeof chapter.title !== "string" ||
      unicodeLength(chapter.title) > 1000 ||
      typeof chapter.excerpt !== "string" ||
      unicodeLength(chapter.excerpt) > 280
    ) {
      invalidResponse();
    }
    if (chapterIds.has(chapter.id)) invalidResponse();
    chapterIds.add(chapter.id);
    return {
      id: chapter.id,
      title: chapter.title,
      words: safeCount(chapter.words),
      excerpt: chapter.excerpt,
    };
  });
  const countsRecord = record.counts as Record<string, unknown>;
  if (
    !hasExactKeys(countsRecord, [
      "manuscriptChapters",
      "manuscriptWords",
      "exportedChapters",
      "exportedWords",
    ])
  ) {
    invalidResponse();
  }
  const counts = {
    manuscriptChapters: safeCount(countsRecord.manuscriptChapters),
    manuscriptWords: safeCount(countsRecord.manuscriptWords),
    exportedChapters: safeCount(countsRecord.exportedChapters),
    exportedWords: safeCount(countsRecord.exportedWords),
  };
  let exportedWords = 0;
  for (const chapter of chapters) {
    if (exportedWords > Number.MAX_SAFE_INTEGER - chapter.words) invalidResponse();
    exportedWords += chapter.words;
  }
  if (
    counts.exportedChapters !== chapters.length ||
    counts.exportedWords !== exportedWords ||
    counts.manuscriptChapters < counts.exportedChapters ||
    counts.manuscriptWords < counts.exportedWords
  ) {
    invalidResponse();
  }
  const seenWarnings = new Set<ManuscriptExportWarningCode>();
  const warnings = record.warnings.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) invalidResponse();
    const warning = value as Record<string, unknown>;
    if (!hasExactKeys(warning, ["code", "count"])) invalidResponse();
    if (!EXPORT_WARNING_CODES.has(warning.code as ManuscriptExportWarningCode)) invalidResponse();
    const code = warning.code as ManuscriptExportWarningCode;
    if (seenWarnings.has(code)) invalidResponse();
    seenWarnings.add(code);
    const count = safeCount(warning.count);
    if (count < 1) invalidResponse();
    return { code, count };
  });
  const base = {
    preset: expectedPreset,
    revision: Number(record.revision),
    sourceSha256: record.sourceSha256,
    fileName: expectedFileName,
    chapters,
    counts,
    warnings,
  };
  if (expectedPreset !== "epub") return base as ManuscriptDocxPreview;
  if (!record.metadata || typeof record.metadata !== "object" || Array.isArray(record.metadata)) {
    invalidResponse();
  }
  const metadata = record.metadata as Record<string, unknown>;
  if (
    !hasExactKeys(metadata, ["title", "author", "language"]) ||
    typeof metadata.title !== "string" ||
    !metadata.title.trim() ||
    unicodeLength(metadata.title) > 1000 ||
    metadata.title !== metadata.title.trim() ||
    typeof metadata.author !== "string" ||
    unicodeLength(metadata.author) > 1000 ||
    metadata.author !== metadata.author.trim() ||
    typeof metadata.language !== "string" ||
    unicodeLength(metadata.language) > 64 ||
    !EPUB_LANGUAGE.test(metadata.language)
  ) {
    invalidResponse();
  }
  return {
    ...base,
    preset: "epub",
    fileName: "Quiltor-Manuskript.epub",
    metadata: {
      title: metadata.title as string,
      author: metadata.author as string,
      language: metadata.language as string,
    },
  };
}

/** The server names the file in its contract; the author gets it in the interface language. */
function exportFileName(name: ManuscriptExportPreview["fileName"]): string {
  const messages = currentMessages();
  switch (name) {
    case "Quiltor-Manuskript.docx":
      return `${messages.fileManuscript}.docx`;
    case "Quiltor-Normseite.docx":
      return `${messages.fileStandardPage}.docx`;
    case "Quiltor-Manuskript.epub":
      return `${messages.fileManuscript}.epub`;
  }
}

/**
 * How long a manuscript save may go without an answer before the client gives it up and asks the
 * server whether its text arrived, and how long that question may take (D-F-R2-5). The author is
 * told after SAVE_SLOW_HINT_MS already (app/Application.tsx); nothing is sent again on its own.
 */
export const MANUSCRIPT_SAVE_TIMEOUT_MS = 60_000;
export const SAVE_CLARIFY_TIMEOUT_MS = 15_000;

export function createManuscriptHttpGateway(state: HttpApplicationState): ManuscriptGateway {
  return createDocumentTransport<Manuscript>(state, {
    url: "/api/manuscript",
    kind: "manuscript",
    decode: decodeManuscriptV1,
    encode: encodeManuscriptV1,
    saveTimeout: {
      afterMs: MANUSCRIPT_SAVE_TIMEOUT_MS,
      clarifyMs: SAVE_CLARIFY_TIMEOUT_MS,
      same: (stored, sent) => isSameDocumentV1("manuscript", stored, sent),
    },
  });
}

export function createStoryWorldHttpGateway(state: HttpApplicationState): StoryWorldGateway {
  return createDocumentTransport<FigureState>(state, {
    url: "/api/state",
    kind: "figures",
    decode: decodeStoryWorldV1,
    encode: encodeStoryWorldV1,
  });
}

export function createStoryboardsHttpGateway(state: HttpApplicationState): StoryboardsGateway {
  return createDocumentTransport<StoryboardState>(state, {
    url: "/api/storyboards",
    kind: "storyboards",
    decode: decodeStoryboardsV1,
    encode: encodeStoryboardsV1,
  });
}

/**
 * How long the client waits for the book PDF before it stops loading and says so.
 * The server gives a render 80 s and then answers 502 itself; this leaves room for
 * that answer and a slow proxy, and ends the wait even when a proxy never answers
 * at all (T-370).
 */
export const BOOK_PDF_TIMEOUT_MS = 120_000;

export function createDocumentsHttpGateway(
  state: HttpApplicationState,
  platform: PlatformGateway,
): DocumentsGateway {
  const renderBookPdf = async (): Promise<Blob> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BOOK_PDF_TIMEOUT_MS);
    try {
      const response = await whileExporting(() =>
        fetchOrFail(BOOK_PDF_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(withWorldBody(state, {})),
          signal: controller.signal,
        }),
      );
      if (!response.ok) throw httpResponseError(response, await readJson(response));
      return await readBlob(response);
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ApplicationGatewayError(
          "The book PDF did not finish in time.",
          BOOK_PDF_TIMEOUT_CODE,
          {
            category: "unavailable",
            retryable: true,
          },
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  const saveBookPdf = (blob: Blob): Promise<void> =>
    saveBlob(
      platform,
      `${currentMessages().fileBook}-${new Date().toISOString().slice(0, 10)}.pdf`,
      blob,
      currentMessages().exportFailed,
    );

  const previewManuscriptExport = async (preset: ManuscriptExportPreset) => {
    const response = await fetchOrFail(withWorldQuery(state, "/api/manuscript-export/preview"), {
      method: "POST",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ preset }),
    });
    const data = await readJson(response);
    if (!response.ok) throw httpResponseError(response, data);
    if (!data || typeof data !== "object" || Array.isArray(data)) invalidResponse();
    const record = data as Record<string, unknown>;
    if (!hasExactKeys(record, ["ok", "preview"]) || record.ok !== true) invalidResponse();
    return { ok: true as const, preview: decodeManuscriptExportPreview(record.preview, preset) };
  };

  const renderManuscriptExport = async (
    preview: ManuscriptExportPreview,
    acknowledgedWarnings: ManuscriptExportWarningCode[],
  ) => {
    const mediaType = preview.preset === "epub" ? EPUB_MEDIA_TYPE : DOCX_MEDIA_TYPE;
    const endpoint = preview.preset === "epub" ? "epub" : "docx";
    const response = await fetchOrFail(
      withWorldQuery(state, `/api/manuscript-export/${endpoint}`),
      {
        method: "POST",
        cache: "no-store",
        headers: { "Content-Type": "application/json", Accept: mediaType },
        body: JSON.stringify({
          preset: preview.preset,
          revision: preview.revision,
          sourceSha256: preview.sourceSha256,
          acknowledgedWarnings: [...acknowledgedWarnings],
        }),
      },
    );
    if (!response.ok) throw httpResponseError(response, await readJson(response));
    if (response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() !== mediaType) {
      invalidResponse();
    }
    const blob = await readBlob(response);
    if (!blob.size) invalidResponse();
    return blob;
  };

  const saveManuscriptExport = async (
    blob: Blob,
    fileName: ManuscriptExportPreview["fileName"],
  ): Promise<"saved" | "cancelled"> => {
    const result = await platform.files.save(exportFileName(fileName), blob);
    if (result.status === "saved" || result.status === "cancelled") return result.status;
    throw new FileSaveError(saveFailureMessage(result, currentMessages().exportFailed));
  };

  const previewManuscriptDocx = async (preset: ManuscriptDocxPreset) => {
    const result = await previewManuscriptExport(preset);
    return { ok: true as const, preview: result.preview as ManuscriptDocxPreview };
  };
  const renderManuscriptDocx = (
    preview: ManuscriptDocxPreview,
    acknowledgedWarnings: ManuscriptDocxWarningCode[],
  ) => renderManuscriptExport(preview, acknowledgedWarnings);
  const saveManuscriptDocx = (blob: Blob, fileName: ManuscriptDocxPreview["fileName"]) =>
    saveManuscriptExport(blob, fileName);

  const storedRevisions = async (): Promise<StoredRevisions> => {
    const data = await requestJson<Record<string, unknown> | null>(
      withWorldQuery(state, "/api/revisions"),
    );
    const { manuscript, figures, storyboards } = (data?.revisions ?? {}) as Record<string, unknown>;
    if (data?.ok !== true) invalidResponse();
    return {
      manuscript: safeCount(manuscript),
      figures: safeCount(figures),
      storyboards: safeCount(storyboards),
    };
  };

  return {
    storedRevisions,
    renderBookPdf,
    saveBookPdf,
    bookPdf: async () => saveBookPdf(await renderBookPdf()),
    previewManuscriptExport,
    renderManuscriptExport,
    saveManuscriptExport,
    previewManuscriptDocx,
    renderManuscriptDocx,
    saveManuscriptDocx,
  };
}
