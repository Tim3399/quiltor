import { decodeManuscriptV1, encodeManuscriptV1 } from "./manuscript";
import { decodeStoryboardsV1, encodeStoryboardsV1 } from "./storyboards";
import { decodeStoryWorldV1, encodeStoryWorldV1 } from "./storyWorld";

const CODECS = {
  manuscript: [encodeManuscriptV1, decodeManuscriptV1],
  figures: [encodeStoryWorldV1, decodeStoryWorldV1],
  storyboards: [encodeStoryboardsV1, decodeStoryboardsV1],
} as unknown as Record<
  "manuscript" | "figures" | "storyboards",
  [(model: unknown) => object, (wire: unknown) => { document: unknown }]
>;

/** The document as this version would read it back after sending it; undefined if it cannot. */
function sentAndRead(family: keyof typeof CODECS, value: unknown): unknown {
  const [encode, decode] = CODECS[family];
  try {
    return decode(JSON.parse(JSON.stringify(encode(value)))).document;
  } catch {
    return undefined;
  }
}

/**
 * Whether this is a document this version can send and read again. A draft may come from
 * another version of the app; one that fails here is not taken over (T-427).
 */
export function isDocumentV1(family: keyof typeof CODECS, value: unknown): boolean {
  return sentAndRead(family, value) !== undefined;
}

function sortedKeys(_key: string, value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * Whether two documents say the same. The server returns a document in an order of its own, and
 * a document that was edited is written in yet another one.
 */
export function isSameDocumentV1(
  family: keyof typeof CODECS,
  one: unknown,
  other: unknown,
): boolean {
  const [a, b] = [sentAndRead(family, one), sentAndRead(family, other)];
  if (a === undefined || b === undefined) return false;
  return JSON.stringify(a, sortedKeys) === JSON.stringify(b, sortedKeys);
}
