import type { Page } from "@playwright/test";
import { encodeManuscriptV1 } from "../../../packages/client/src/platform/contracts/v1/manuscript";
import { putVersioned } from "./seed";

/** Saves `body` as the text of the only chapter, past the interface. */
export async function saveText(page: Page, world: string, body: string) {
  await putVersioned(page, `/api/manuscript?world=${world}`, (revision) =>
    encodeManuscriptV1(
      { chapters: [{ id: "anfang", title: "Ankunft am Hafen", body, note: "" }] },
      revision,
    ),
  );
}
