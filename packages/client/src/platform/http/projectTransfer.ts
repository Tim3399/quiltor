import { isRecord } from "../../shared/isRecord";
import type {
  ProjectTransferCounts,
  ProjectTransferGateway,
  ProjectTransferPreview,
} from "../application";
import type { WorldInfoWireV1 } from "../contracts/v1/worlds";
import { decodeWorldInfoV1 } from "../contracts/v1/worlds";
import {
  fetchOrFail,
  httpResponseError,
  invalidResponse,
  newRequestKey,
  readBlob,
  readJson,
  safeCount,
} from "./request";

const ARCHIVE_MEDIA_TYPE = "application/zip";

function decodePreview(record: unknown): ProjectTransferPreview {
  if (!isRecord(record)) invalidResponse();
  const { counts, includes } = record;
  if (
    typeof record.title !== "string" ||
    !isRecord(counts) ||
    !isRecord(includes) ||
    includes.trash !== true ||
    includes.history !== false
  ) {
    invalidResponse();
  }
  const countRecord = counts as Record<keyof ProjectTransferCounts, unknown>;
  return {
    title: record.title,
    counts: {
      chapters: safeCount(countRecord.chapters),
      bookChapters: safeCount(countRecord.bookChapters),
      setAsideChapters: safeCount(countRecord.setAsideChapters),
      trashedChapters: safeCount(countRecord.trashedChapters),
      figures: safeCount(countRecord.figures),
      storyboards: safeCount(countRecord.storyboards),
      images: safeCount(countRecord.images),
    },
    includes: { trash: true, history: false },
  };
}

async function upload(url: string, archive: Blob, requestKey?: string) {
  const response = await fetchOrFail(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      ...(requestKey ? { "Idempotency-Key": requestKey } : {}),
    },
    body: archive,
  });
  const data = await readJson(response);
  if (!response.ok) throw httpResponseError(response, data);
  return data;
}

export function createProjectTransferHttpGateway(): ProjectTransferGateway {
  return {
    exportProject: async (worldId) => {
      const response = await fetchOrFail(
        `/api/project-transfer/export?world=${encodeURIComponent(worldId)}`,
        { cache: "no-store", headers: { Accept: ARCHIVE_MEDIA_TYPE } },
      );
      if (!response.ok) throw httpResponseError(response, await readJson(response));
      return readBlob(response);
    },
    preview: async (archive) => {
      const data = await upload("/api/project-transfer/preview", archive);
      if (!isRecord(data) || data.ok !== true) invalidResponse();
      return { ok: true, preview: decodePreview(data.preview) };
    },
    createRequestKey: newRequestKey,
    importProject: async (archive, requestKey) => {
      const data = await upload("/api/project-transfer/import", archive, requestKey);
      if (!isRecord(data) || data.ok !== true) invalidResponse();
      try {
        return { ok: true, world: decodeWorldInfoV1(data.world as WorldInfoWireV1) };
      } catch {
        invalidResponse();
      }
    },
  };
}
