import type { WorldInfo } from "../../modules/story-world";
import type { SaveMark, VersionedDocument, VersionedDocumentGateway } from "../application";
import { ApplicationGatewayError } from "../application";
import { type DecodedDocumentV1, DOCUMENT_MEDIA_TYPE_V1 } from "../contracts/v1/documentEnvelope";
import { decodeWorldInfoV1 } from "../contracts/v1/worlds";
import { currentMessages } from "./locale";
import {
  currentWorldSelection,
  fetchOrFail,
  type HttpApplicationState,
  type HttpWorldSelection,
  httpResponseError,
  isCurrentWorldSelection,
  readJson,
  withSelectedWorldQuery,
} from "./request";

type DocumentKind = keyof HttpApplicationState["revisions"];

function invalidDocumentResponse(): ApplicationGatewayError {
  return new ApplicationGatewayError(currentMessages().errorInvalidResponse, "invalid_response");
}

function staleDocumentSelection(): ApplicationGatewayError {
  return new ApplicationGatewayError(
    currentMessages().errorConflict,
    "document.revision_conflict",
    {
      category: "conflict",
      retryable: true,
    },
  );
}

function responseRevision(response: Response): number | undefined {
  const header = response.headers.get("ETag");
  if (header === null) return undefined;
  // A compressing proxy may weaken the tag or append its coding to it: Caddy's `encode`
  // turns "7" into "7-zstd" (RFC 9110 8.8.3). Only those known codings are accepted.
  const match = /^(?:W\/)?"(\d+)(?:-(?:gzip|zstd|br))?"$/.exec(header);
  if (!match) throw invalidDocumentResponse();
  const revision = Number(match[1]);
  if (!Number.isSafeInteger(revision) || revision < 0) throw invalidDocumentResponse();
  return revision;
}

/** A random id of a line of work. `randomUUID` exists on secure origins only, `getRandomValues` always. */
function writerId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** Saves of one writer, each containing the one before. Only in memory: a reloaded or duplicated
 * tab is another writer, as it has to be. */
interface Line {
  readonly writer: string;
  last?: SaveMark;
}

const newLine = (): Line => ({ writer: writerId() });

function formatMark({ writer, seq }: SaveMark): string {
  return `${writer}:${seq}`;
}

export function createDocumentTransport<TModel extends object>(
  state: HttpApplicationState,
  {
    url,
    kind,
    decode,
    encode,
  }: {
    url: string;
    kind: DocumentKind;
    decode: (wire: unknown) => DecodedDocumentV1<TModel>;
    encode: (model: TModel, revision?: number) => object;
  },
): VersionedDocumentGateway<TModel> {
  const peekSelections = new WeakMap<VersionedDocument<TModel>, HttpWorldSelection>();
  const read = async (): Promise<{
    versioned: VersionedDocument<TModel>;
    selection: HttpWorldSelection;
  }> => {
    const selection = currentWorldSelection(state);
    const response = await fetchOrFail(withSelectedWorldQuery(selection, url), {
      cache: "no-store",
      headers: { Accept: DOCUMENT_MEDIA_TYPE_V1 },
    });
    const data = await readJson(response);
    if (!response.ok) throw httpResponseError(response, data);
    let decoded: DecodedDocumentV1<TModel>;
    try {
      decoded = decode(data);
    } catch {
      throw invalidDocumentResponse();
    }
    const taggedRevision = responseRevision(response);
    if (
      taggedRevision !== undefined &&
      decoded.revision !== undefined &&
      taggedRevision !== decoded.revision
    ) {
      throw invalidDocumentResponse();
    }
    return {
      versioned: {
        document: decoded.document,
        revision: decoded.revision ?? taggedRevision ?? 0,
      },
      selection,
    };
  };

  // The line of work that save() goes on with, and the version it stands on. Every way to
  // another version makes a new line, here and nowhere else (D-430): the server takes a line's
  // next save for one that contains the save before, answered or not.
  let line = newLine();
  let ground: { selection: HttpWorldSelection; revision: number } | undefined;
  const standOn = (revision: number, next: Line) => {
    state.revisions[kind] = revision;
    ground = { selection: currentWorldSelection(state), revision };
    line = next;
  };
  const currentLine = (): Line => {
    const revision = state.revisions[kind];
    if (!ground) ground = { selection: currentWorldSelection(state), revision };
    // Another world was selected, or the version changed by another way than this one.
    else if (!isCurrentWorldSelection(state, ground.selection) || ground.revision !== revision)
      standOn(revision, newLine());
    return line;
  };
  // The saveExpected() that is out. The very same request is not sent a second time meanwhile:
  // two saves of one writer are never out at once.
  let out:
    | { body: string; selection: HttpWorldSelection; answer: ReturnType<typeof put> }
    | undefined;
  // The last one whose answer was lost. Sent again word for word it is the same request, and
  // goes on under the same writer.
  let unanswered: { body: string; on: Line; selection: HttpWorldSelection } | undefined;

  const put = async (
    body: string,
    expectedRevision: number,
    on: Line,
    continues: readonly SaveMark[],
    onSent?: (mark: SaveMark) => void,
  ) => {
    // Everything up to the fetch runs before the first await, so the mark is known as soon as
    // the caller has its promise.
    const mark: SaveMark = { writer: on.writer, seq: (on.last?.seq ?? 0) + 1 };
    on.last = mark;
    onSent?.(mark);
    const selection = currentWorldSelection(state);
    const response = await fetchOrFail(withSelectedWorldQuery(selection, url), {
      method: "PUT",
      headers: {
        Accept: DOCUMENT_MEDIA_TYPE_V1,
        "Content-Type": "application/json",
        "If-Match": `"${expectedRevision}"`,
        "Quiltor-Save": formatMark(mark),
        ...(continues.length > 0
          ? { "Quiltor-Save-Continues": continues.map(formatMark).join(", ") }
          : {}),
      },
      body,
    });
    const result = await readJson(response);
    if (!response.ok) throw httpResponseError(response, result);
    if (result === null || typeof result !== "object" || Array.isArray(result)) {
      throw invalidDocumentResponse();
    }
    const record = result as Record<string, unknown>;
    if (
      record.ok !== true ||
      typeof record.zeit !== "string" ||
      typeof record.revision !== "number" ||
      !Number.isSafeInteger(record.revision) ||
      record.revision < 0
    ) {
      throw invalidDocumentResponse();
    }
    if (
      record.warnings !== undefined &&
      (!Array.isArray(record.warnings) ||
        record.warnings.some((warning) => warning !== "backup.mirror_failed"))
    ) {
      throw invalidDocumentResponse();
    }
    const taggedRevision = responseRevision(response);
    if (taggedRevision !== undefined && taggedRevision !== record.revision) {
      throw invalidDocumentResponse();
    }
    let world: WorldInfo | undefined;
    if (record.world !== undefined) {
      try {
        world = decodeWorldInfoV1(record.world);
      } catch {
        throw invalidDocumentResponse();
      }
    }
    const health =
      record.health === "ok" || record.health === "damaged"
        ? (record.health as "ok" | "damaged")
        : undefined;
    return {
      ok: true as const,
      zeit: record.zeit,
      revision: record.revision,
      ...(record.warnings ? { warnings: record.warnings as Array<"backup.mirror_failed"> } : {}),
      ...(world ? { world } : {}),
      ...(health ? { health } : {}),
    };
  };

  const isConflict = (reason: unknown) =>
    reason instanceof ApplicationGatewayError && reason.category === "conflict";

  // What was saved is the version the author goes on with, unless another came meanwhile; the
  // caller decides, once it shows what was saved.
  const goingOn = (from: Line, selection: HttpWorldSelection, revision: number, on: Line) => {
    let went: boolean | undefined;
    return () => {
      if (went === undefined) {
        went = from === line && isCurrentWorldSelection(state, selection);
        if (went) standOn(revision, on);
      }
      return went;
    };
  };

  const save = async (data: TModel) => {
    const on = currentLine();
    const selection = currentWorldSelection(state);
    const expected = state.revisions[kind];
    // Encoding first: what throws was never sent.
    const body = JSON.stringify(encode(data, expected));
    const stillHere = () => on === line && isCurrentWorldSelection(state, selection);
    try {
      const result = await put(body, expected, on, []);
      // An answer from before another version was loaded says nothing about that one.
      if (stillHere()) standOn(result.revision, on);
      return result;
    } catch (reason) {
      // The server has something else: what is sent from now on does not go on from here.
      if (isConflict(reason) && stillHere()) standOn(expected, newLine());
      throw reason;
    }
  };

  const saveExpected = async (
    data: TModel,
    expectedRevision: number,
    continues: readonly SaveMark[] = [],
    onSent?: (mark: SaveMark) => void,
  ) => {
    const from = currentLine();
    const selection = currentWorldSelection(state);
    const body = JSON.stringify(encode(data, expectedRevision));
    if (out?.body === body && isCurrentWorldSelection(state, out.selection)) return out.answer;
    const repeated =
      unanswered?.body === body && isCurrentWorldSelection(state, unanswered.selection);
    const on = repeated && unanswered ? unanswered.on : newLine();
    const answer = put(body, expectedRevision, on, continues, onSent);
    out = { body, selection, answer };
    try {
      const result = await answer;
      if (unanswered?.on === on) unanswered = undefined;
      return { ...result, goOn: goingOn(from, selection, result.revision, on) };
    } catch (reason) {
      if (!isConflict(reason)) unanswered = { body, on, selection };
      else if (unanswered?.on === on) unanswered = undefined;
      throw reason;
    } finally {
      if (out?.answer === answer) out = undefined;
    }
  };

  return {
    load: async () => {
      const { versioned, selection } = await read();
      if (isCurrentWorldSelection(state, selection)) standOn(versioned.revision, newLine());
      return versioned.document;
    },
    peek: async () => {
      const { versioned, selection } = await read();
      peekSelections.set(versioned, selection);
      return versioned;
    },
    adoptPersisted: (versioned) => {
      const selection = peekSelections.get(versioned);
      if (selection && !isCurrentWorldSelection(state, selection)) throw staleDocumentSelection();
      standOn(versioned.revision, newLine());
      return versioned.document;
    },
    save,
    revision: () => state.revisions[kind],
    saveExpected,
    saveMark: () => currentLine().last,
    leaveLine: () => {
      standOn(state.revisions[kind], newLine());
      unanswered = undefined;
    },
  };
}
