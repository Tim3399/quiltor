import { decodeManuscriptV1, encodeManuscriptV1 } from "./manuscript";
import { decodeStoryboardsV1, encodeStoryboardsV1 } from "./storyboards";
import { decodeStoryWorldV1, encodeStoryWorldV1 } from "./storyWorld";

const CODECS = {
  manuscript: [encodeManuscriptV1, decodeManuscriptV1],
  figures: [encodeStoryWorldV1, decodeStoryWorldV1],
  storyboards: [encodeStoryboardsV1, decodeStoryboardsV1],
} as unknown as Record<
  "manuscript" | "figures" | "storyboards",
  [(model: unknown) => object, (wire: unknown) => unknown]
>;

/**
 * Whether this is a document this version can send and read again. A draft may come from
 * another version of the app; one that fails here is not taken over (T-427).
 */
export function isDocumentV1(family: keyof typeof CODECS, value: unknown): boolean {
  const [encode, decode] = CODECS[family];
  try {
    decode(JSON.parse(JSON.stringify(encode(value))));
    return true;
  } catch {
    return false;
  }
}
