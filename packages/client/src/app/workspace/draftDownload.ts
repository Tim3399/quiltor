import type { Translate } from "../../i18n";
import type { Manuscript } from "../../modules/manuscript";
import { manuscriptText } from "../../modules/recovery";
import { FileSaveError, isDocumentV1, quiltorClient, saveFailureMessage } from "../../platform";
import type { DocumentFamily, PageDraft } from "./draftStore";

/**
 * Hands the author the draft as a file: the manuscript as its text, where this version can read
 * it, and everything else as the data it is. A failed save throws what the author is told.
 */
export async function downloadDraft(
  family: DocumentFamily,
  draft: PageDraft,
  t: Translate,
): Promise<void> {
  const readable = family === "manuscript" && isDocumentV1(family, draft.value);
  const [name, content, type] = readable
    ? [
        `${t("fileDraft")}.txt`,
        manuscriptText(draft.value as Manuscript),
        "text/plain;charset=utf-8",
      ]
    : [
        `${t("fileDraft")}.json`,
        JSON.stringify(draft.value, null, 2),
        "application/json;charset=utf-8",
      ];
  const result = await quiltorClient.platform.files.save(name, new Blob([content], { type }));
  if (result.status === "failed")
    throw new FileSaveError(saveFailureMessage(result, t("recoveryExportFailed")));
}
