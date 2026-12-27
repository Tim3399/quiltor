import type { Manuscript } from "../../modules/manuscript";
import { manuscriptText } from "../../modules/recovery";
import { quiltorClient } from "../../platform";
import type { DocumentFamily, PageDraft } from "./draftStore";

/** Whether the chapters can be read, whatever else in the manuscript this version refuses (T-700). */
function hasReadableChapters(value: unknown): value is Pick<Manuscript, "chapters"> {
  const chapters = (value as { chapters?: unknown } | null)?.chapters;
  return (
    Array.isArray(chapters) &&
    chapters.every(
      (chapter) => typeof chapter?.title === "string" && typeof chapter?.body === "string",
    )
  );
}

/**
 * Hands the author the draft as a file: the manuscript as its text, where its chapters can be
 * read, and everything else as the data it is.
 */
export async function downloadDraft(family: DocumentFamily, draft: PageDraft): Promise<void> {
  const [name, content, type] =
    family === "manuscript" && hasReadableChapters(draft.value)
      ? ["Quiltor-Entwurf.txt", manuscriptText(draft.value), "text/plain;charset=utf-8"]
      : [
          "Quiltor-Entwurf.json",
          JSON.stringify(draft.value, null, 2),
          "application/json;charset=utf-8",
        ];
  const result = await quiltorClient.platform.files.save(name, new Blob([content], { type }));
  if (result.status === "failed") throw new Error(result.error ?? "download failed");
}
