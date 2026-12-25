import { expect, type Page } from "@playwright/test";
import { encodeManuscriptV1 } from "../../../packages/client/src/platform/contracts/v1/manuscript";
import { ifMatch, revisionFromEtag } from "./etag";

/** Saves `body` as the text of the only chapter, past the interface. */
export async function saveText(page: Page, world: string, body: string) {
  const endpoint = `/api/manuscript?world=${world}`;
  const current = await page.request.get(endpoint);
  expect(current.ok()).toBe(true);
  expect(current.headers().etag).toBeTruthy();
  const revision = revisionFromEtag(current.headers().etag);
  const saved = await page.request.put(endpoint, {
    headers: { "If-Match": ifMatch(revision) },
    data: encodeManuscriptV1(
      { chapters: [{ id: "anfang", title: "Ankunft am Hafen", body, note: "" }] },
      revision,
    ),
  });
  expect(saved.ok(), await saved.text()).toBe(true);
}
