import { decodeManuscriptV1 } from "../contracts/v1/manuscript";
import { decodeStoryboardsV1 } from "../contracts/v1/storyboards";
import { decodeStoryWorldV1 } from "../contracts/v1/storyWorld";
import { invalidResponse } from "./request";

/** The warnings of an answer, to be spread into the result: none, or a list of the one known. */
export function decodeWarnings<W extends string>(value: unknown, known: W): { warnings?: W[] } {
  if (value === undefined) return {};
  if (!Array.isArray(value) || value.some((warning) => warning !== known)) invalidResponse();
  return { warnings: value };
}

/** The three documents of a version that is looked at before it is taken. */
export function decodePreviewDocuments(documents: Record<string, unknown>) {
  try {
    return {
      manuscript: decodeManuscriptV1(documents.manuscript).document,
      figures: decodeStoryWorldV1(documents.figures).document,
      storyboards: decodeStoryboardsV1(documents.storyboards).document,
    };
  } catch {
    return invalidResponse();
  }
}
