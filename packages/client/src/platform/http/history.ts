import { isRecord } from "../../shared/isRecord";
import {
  type AutomaticStoppedWire,
  type ChapterComparisonResult,
  type ChapterTimelineChange,
  type ChapterTimelineEntry,
  type ChapterTimelinePage,
  type ChapterTimelineRequest,
  type HistoryGateway,
  isComparisonBusy,
  type SnapshotChangesWire,
  type SnapshotKindWire,
} from "../application";
import {
  type HttpApplicationState,
  invalidResponse,
  postJson,
  requestJson,
  withWorldQuery,
} from "./request";

const SNAPSHOT_KINDS: ReadonlySet<SnapshotKindWire> = new Set<SnapshotKindWire>([
  "manual",
  "automatic",
  "changes",
  "before-restore",
  "cloud-sync",
  "before-cloud-sync",
  "cloud-sync-conflict",
]);
const TIMELINE_CHANGES: ReadonlySet<ChapterTimelineChange> = new Set<ChapterTimelineChange>([
  "created",
  "edited",
  "deleted",
  "unknown",
]);

function isTimelineEntry(value: unknown): value is ChapterTimelineEntry {
  return (
    isRecord(value) &&
    typeof value.hash === "string" &&
    typeof value.shortHash === "string" &&
    typeof value.date === "string" &&
    typeof value.subject === "string" &&
    SNAPSHOT_KINDS.has(value.kind as SnapshotKindWire) &&
    TIMELINE_CHANGES.has(value.change as ChapterTimelineChange)
  );
}

/** The timeline answer, checked: the panel words every change itself, so an unknown one is
 * a server it does not understand rather than something to show. */
function chapterTimelineResult(value: unknown): ChapterTimelinePage {
  const wire = value as { ok?: unknown; entries?: unknown; skipped?: unknown; next?: unknown };
  if (
    wire?.ok !== true ||
    !Array.isArray(wire.entries) ||
    !wire.entries.every(isTimelineEntry) ||
    typeof wire.skipped !== "number" ||
    !Number.isInteger(wire.skipped) ||
    wire.skipped < 0 ||
    (wire.next !== null && typeof wire.next !== "string")
  ) {
    invalidResponse();
  }
  return {
    entries: wire.entries.map(({ hash, shortHash, date, subject, kind, change }) => ({
      hash,
      shortHash,
      date,
      subject,
      kind,
      change,
    })),
    skipped: wire.skipped,
    next: wire.next,
  };
}

function timelineQuery(chapterId: string, { limit, before }: ChapterTimelineRequest): string {
  const query = new URLSearchParams({ chapterId });
  if (limit !== undefined) query.set("limit", String(limit));
  if (before) query.set("before", before);
  return `/api/history/chapter-timeline?${query.toString()}`;
}

/** How long to wait before a comparison that found no place is asked for again. */
const BUSY_WAITS_MS = [1000, 2000, 4000];

/** Ask for a comparison, and again a few times while others take the places (T-692). An answer
 * nobody waits for any more is not asked for again. */
async function whenFree<T>(ask: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (const wait of BUSY_WAITS_MS) {
    try {
      return await ask();
    } catch (error) {
      if (!isComparisonBusy(error)) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
    signal?.throwIfAborted();
  }
  return ask();
}

export function createHistoryHttpGateway(state: HttpApplicationState): HistoryGateway {
  const compared = <T>(path: string, signal?: AbortSignal): Promise<T> => {
    // The world of the first question stays, also where another one is opened meanwhile.
    const url = withWorldQuery(state, path);
    return whenFree(() => requestJson<T>(url, { signal }), signal);
  };
  return {
    log: () =>
      requestJson<{
        ok: boolean;
        commits: Array<{
          hash: string;
          shortHash: string;
          date: string;
          subject: string;
          kind?: SnapshotKindWire;
          changes?: SnapshotChangesWire;
        }>;
        automaticStopped?: AutomaticStoppedWire;
      }>(withWorldQuery(state, "/api/history")),
    restore: async (id: string, requestKey: string) => {
      await postJson<{ ok: true }>(
        withWorldQuery(state, "/api/history/restore"),
        { id },
        undefined,
        { "Idempotency-Key": requestKey },
      );
    },
    diff: (ref = "WORK", word = true, all = false, signal?: AbortSignal) =>
      compared<{
        ok: boolean;
        diff: string;
        newFiles: string[];
        mode: "word" | "line";
        rough?: boolean;
      }>(
        `/api/history/diff?ref=${encodeURIComponent(ref)}&mode=${word ? "word" : "line"}&all=${all ? 1 : 0}`,
        signal,
      ),
    textVersion: (ref: string, chapter: number, title: string) =>
      compared<{ ok: boolean; isNew: boolean; text: string }>(
        `/api/history/chapter-text?ref=${encodeURIComponent(ref)}&chapter=${chapter}&title=${encodeURIComponent(title)}`,
      ),
    chapterComparison: (ref: string, chapterId: string, signal?: AbortSignal) =>
      compared<ChapterComparisonResult>(
        `/api/history/chapter-comparison?ref=${encodeURIComponent(ref)}&chapterId=${encodeURIComponent(chapterId)}`,
        signal,
      ),
    chapterTimeline: async (chapterId: string, request: ChapterTimelineRequest = {}) =>
      chapterTimelineResult(
        await compared<unknown>(timelineQuery(chapterId, request), request.signal),
      ),
  };
}
